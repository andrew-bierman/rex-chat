// The CLIs report the version in package.json, so a release bump only edits that file.
import pkg from "../package.json" with { type: "json" };

export const VERSION: string = pkg.version;
