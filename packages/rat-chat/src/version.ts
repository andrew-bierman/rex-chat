// The CLIs report the version in package.json, which reads 0.0.0 on branches and the real number in a tag.
import pkg from "../package.json" with { type: "json" };

export const VERSION: string = pkg.version;
