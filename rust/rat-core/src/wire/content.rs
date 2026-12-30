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
                let ext = extension(&name);
                let mime = if ext.eq_ignore_ascii_case("pdf") {
                    "application/pdf"
                } else if is_text(ext) {
                    "text/plain"
                } else {
                    return Err(INVALID);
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
                    || has_disallowed_control(&text)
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
    ["txt", "md", "csv", "json", "log"]
        .iter()
        .any(|candidate| ext.eq_ignore_ascii_case(candidate))
}

/// Matches `text.chars().any(|c| c.is_control() && !matches!(c, '\t' | '\n' | '\r'))`
/// via raw UTF-8 byte scanning without decoding every Unicode scalar value.
/// Unicode control characters are strictly `U+0000..=U+001F`, `U+007F`, and
/// `U+0080..=U+009F` (UTF-8 `0xC2 0x80..=0x9F`).
fn has_disallowed_control(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut idx = 0;
    while idx < bytes.len() {
        let byte = bytes[idx];
        if (byte < 0x20 && !matches!(byte, b'\t' | b'\n' | b'\r')) || byte == 0x7f {
            return true;
        }
        if byte == 0xc2 && idx + 1 < bytes.len() && (0x80..=0x9f).contains(&bytes[idx + 1]) {
            return true;
        }
        idx += 1;
    }
    false
}

#[inline]
fn is_unencoded_uri_path_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric()
        || matches!(
            byte,
            b'/' | b'-'
                | b'.'
                | b'_'
                | b'~'
                | b':'
                | b'@'
                | b'!'
                | b'$'
                | b'&'
                | b'\''
                | b'('
                | b')'
                | b'*'
                | b'+'
                | b','
                | b';'
                | b'='
        )
}

fn valid_relative_segments(path: &str) -> bool {
    !path
        .split('/')
        .any(|part| part.is_empty() || part == "." || part == "..")
}

fn local_path(uri: &str) -> Option<String> {
    let encoded = uri.strip_prefix("file://")?.strip_prefix('/')?;
    if encoded.is_empty() || encoded.len() > 4096 {
        return None;
    }
    if !encoded.as_bytes().contains(&b'%') {
        return (encoded.bytes().all(is_unencoded_uri_path_byte)
            && valid_relative_segments(encoded))
        .then(|| encoded.to_owned());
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
            byte if is_unencoded_uri_path_byte(byte) => byte,
            _ => return None,
        };
        decoded.push(decoded_byte);
    }
    let path = String::from_utf8(decoded).ok()?;
    if path.chars().any(|c| c.is_control() || c == '\\') || !valid_relative_segments(&path) {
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

        // Case-insensitive extensions & Unicode C1 control parity.
        let upper_pdf = Attachment::ResourceLink {
            uri: "file:///workspace/SPEC.PDF".into(),
            name: "SPEC.PDF".into(),
            size: 128,
        };
        assert!(upper_pdf.into_block(&none).is_ok());

        let upper_json = Attachment::Resource {
            uri: "file:///workspace/DATA.JSON".into(),
            text: "{\"ok\":true}\n".into(),
        };
        assert!(upper_json.into_block(&all).is_ok());

        let c1_ctrl = Attachment::Resource {
            uri: "file:///workspace/notes.txt".into(),
            text: "bad\u{0085}nel".into(),
        };
        assert!(matches!(
            c1_ctrl.into_block(&all),
            Err(Failure::InvalidAttachment(_))
        ));
    }

    #[test]
    fn has_disallowed_control_matches_char_is_control_for_all_bmp_and_astral_scalars() {
        for cp in 0u32..=0x2000 {
            if let Some(ch) = char::from_u32(cp) {
                let mut buf = [0u8; 4];
                let s = ch.encode_utf8(&mut buf);
                let expected = ch.is_control() && !matches!(ch, '\t' | '\n' | '\r');
                assert_eq!(
                    has_disallowed_control(s),
                    expected,
                    "mismatch at U+{cp:04X}"
                );
            }
        }
        assert!(!has_disallowed_control("日本語 🚀 café — naïve"));
    }
}
