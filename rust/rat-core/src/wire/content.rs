use super::Failure;
use agent_client_protocol::v1::schema::{
    ContentBlock, EmbeddedResource, EmbeddedResourceResource, ImageContent, PromptCapabilities,
    ResourceLink, TextResourceContents,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{ImageFormat, ImageReader, Limits};
use serde::Deserialize;
use std::io::Cursor;

pub const MAX_RICH_REQUEST: usize = 2 * 1024 * 1024;
const MAX_IMAGE: usize = 1024 * 1024;
const MAX_CONTEXT: usize = 64 * 1024;
const INVALID: Failure = Failure::InvalidAttachment("Invalid ACP attachment");

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Attachment {
    ResourceLink {
        uri: String,
        name: String,
        size: u64,
    },
    Resource {
        uri: String,
        text: String,
    },
    Image {
        data: String,
        #[serde(rename = "mimeType")]
        mime_type: String,
    },
}

impl Attachment {
    pub(super) fn into_block(self, caps: &PromptCapabilities) -> Result<ContentBlock, Failure> {
        match self {
            Self::ResourceLink { uri, name, size } => {
                let path = local_path(&uri).ok_or(INVALID)?;
                if path.rsplit('/').next() != Some(name.as_str()) || size > 16 * 1024 * 1024 {
                    return Err(INVALID);
                }
                let mime = match extension(&name).to_ascii_lowercase().as_str() {
                    "pdf" => "application/pdf",
                    ext if is_text(ext) => "text/plain",
                    _ => return Err(INVALID),
                };
                Ok(ContentBlock::ResourceLink(
                    ResourceLink::new(name, uri)
                        .size(size as i64)
                        .mime_type(mime),
                ))
            }
            Self::Resource { uri, text } => {
                if !caps.embedded_context {
                    return Err(Failure::InvalidAttachment(
                        "Agent does not support embedded file context",
                    ));
                }
                let path = local_path(&uri).ok_or(INVALID)?;
                if !is_text(extension(&path))
                    || text.len() > MAX_CONTEXT
                    || text
                        .chars()
                        .any(|c| c.is_control() && !matches!(c, '\t' | '\n' | '\r'))
                {
                    return Err(INVALID);
                }
                Ok(ContentBlock::Resource(EmbeddedResource::new(
                    EmbeddedResourceResource::TextResourceContents(
                        TextResourceContents::new(text, uri).mime_type("text/plain"),
                    ),
                )))
            }
            Self::Image { data, mime_type } => {
                if !caps.image {
                    return Err(Failure::InvalidAttachment(
                        "Agent does not support prompt images",
                    ));
                }
                if !valid_image(&data, &mime_type) {
                    return Err(INVALID);
                }
                Ok(ContentBlock::Image(ImageContent::new(data, mime_type)))
            }
        }
    }
}

fn valid_image(data: &str, mime: &str) -> bool {
    if data.len() > MAX_IMAGE.div_ceil(3) * 4 {
        return false;
    }
    let Ok(bytes) = STANDARD.decode(data) else {
        return false;
    };
    if bytes.len() > MAX_IMAGE {
        return false;
    }
    let format = match mime {
        "image/png" if bytes.ends_with(b"\x00\x00\x00\x00IEND\xaeB\x60\x82") => ImageFormat::Png,
        "image/jpeg" if bytes.ends_with(b"\xff\xd9") => ImageFormat::Jpeg,
        _ => return false,
    };
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    let mut limits = Limits::default();
    limits.max_image_width = Some(4096);
    limits.max_image_height = Some(4096);
    limits.max_alloc = Some(128 * 1024 * 1024);
    reader.limits(limits);
    reader.decode().is_ok()
}

fn extension(name: &str) -> &str {
    name.rsplit_once('.').map_or("", |(_, ext)| ext)
}

fn is_text(ext: &str) -> bool {
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "txt" | "md" | "csv" | "json" | "log"
    )
}

fn local_path(uri: &str) -> Option<String> {
    let encoded = uri.strip_prefix("file://")?.strip_prefix('/')?;
    if encoded.is_empty() || encoded.len() > 4096 {
        return None;
    }
    let mut bytes = encoded.bytes();
    let mut decoded = Vec::with_capacity(encoded.len());
    while let Some(byte) = bytes.next() {
        let decoded_byte = match byte {
            b'%' => {
                let high = (bytes.next()? as char).to_digit(16)?;
                let low = (bytes.next()? as char).to_digit(16)?;
                let value = (high * 16 + low) as u8;
                if value == b'/' {
                    return None;
                }
                value
            }
            b'/' | b'-' | b'.' | b'_' | b'~' | b':' | b'@' | b'!' | b'$' | b'&' | b'\'' | b'('
            | b')' | b'*' | b'+' | b',' | b';' | b'=' => byte,
            value if value.is_ascii_alphanumeric() => value,
            _ => return None,
        };
        decoded.push(decoded_byte);
    }
    let path = String::from_utf8(decoded).ok()?;
    if path.chars().any(|c| c.is_control() || c == '\\')
        || path
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return None;
    }
    Some(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_path_rejects_traversal_encoded_slashes_and_control_bytes() {
        assert_eq!(
            local_path("file:///tmp/notes.md").as_deref(),
            Some("tmp/notes.md")
        );
        assert_eq!(
            local_path("file:///tmp/caf%C3%A9%201.txt").as_deref(),
            Some("tmp/café 1.txt")
        );
        for bad in [
            "file://host/tmp/a.txt",
            "file:///",
            "file:///tmp/%2Fetc/passwd",
            "file:///tmp/%2e%2e/etc/passwd",
            "file:///tmp/../etc/passwd",
            "file:///tmp/./a.txt",
            "file:///tmp/a%00b.txt",
            "file:///tmp/a\\b.txt",
        ] {
            assert_eq!(local_path(bad), None, "expected None for {bad}");
        }
        let too_long = format!("file:///{}", "a".repeat(4097));
        assert_eq!(local_path(&too_long), None);
    }

    #[test]
    fn into_block_enforces_capabilities_extensions_sizes_and_image_validation() {
        let none = PromptCapabilities::default();
        let all = PromptCapabilities::new().image(true).embedded_context(true);

        // ResourceLink: valid txt & pdf, rejects basename mismatch, oversized, and unsupported ext.
        let ok_link = Attachment::ResourceLink {
            uri: "file:///workspace/notes.md".into(),
            name: "notes.md".into(),
            size: 42,
        };
        assert!(ok_link.into_block(&none).is_ok());

        let bad_name = Attachment::ResourceLink {
            uri: "file:///workspace/notes.md".into(),
            name: "other.md".into(),
            size: 42,
        };
        assert!(matches!(
            bad_name.into_block(&none),
            Err(Failure::InvalidAttachment(_))
        ));

        let bad_ext = Attachment::ResourceLink {
            uri: "file:///workspace/run.exe".into(),
            name: "run.exe".into(),
            size: 42,
        };
        assert!(matches!(
            bad_ext.into_block(&none),
            Err(Failure::InvalidAttachment(_))
        ));

        let too_big = Attachment::ResourceLink {
            uri: "file:///workspace/big.txt".into(),
            name: "big.txt".into(),
            size: 16 * 1024 * 1024 + 1,
        };
        assert!(matches!(
            too_big.into_block(&none),
            Err(Failure::InvalidAttachment(_))
        ));

        // Resource: requires embedded_context capability and rejects control chars.
        let res_no_cap = Attachment::Resource {
            uri: "file:///notes.txt".into(),
            text: "hello".into(),
        };
        assert!(matches!(
            res_no_cap.into_block(&none),
            Err(Failure::InvalidAttachment(
                "Agent does not support embedded file context"
            ))
        ));

        let res_ctrl = Attachment::Resource {
            uri: "file:///notes.txt".into(),
            text: "hello\x07world".into(),
        };
        assert!(matches!(
            res_ctrl.into_block(&all),
            Err(Failure::InvalidAttachment(_))
        ));

        let res_ok = Attachment::Resource {
            uri: "file:///notes.txt".into(),
            text: "line1\n\tline2\r\n".into(),
        };
        assert!(res_ok.into_block(&all).is_ok());

        // Image: requires image capability and valid PNG/JPEG payload.
        let img_no_cap = Attachment::Image {
            data: "AAAA".into(),
            mime_type: "image/png".into(),
        };
        assert!(matches!(
            img_no_cap.into_block(&none),
            Err(Failure::InvalidAttachment(
                "Agent does not support prompt images"
            ))
        ));

        let img_bad_png = Attachment::Image {
            data: STANDARD.encode(b"not-a-png"),
            mime_type: "image/png".into(),
        };
        assert!(matches!(
            img_bad_png.into_block(&all),
            Err(Failure::InvalidAttachment(_))
        ));

        // Valid 1x1 transparent PNG.
        const PNG_1X1_B64: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
        let img_ok = Attachment::Image {
            data: PNG_1X1_B64.into(),
            mime_type: "image/png".into(),
        };
        assert!(img_ok.into_block(&all).is_ok());
    }
}
