# Changelog

## 0.1.0

First release. Tested on Linux x64 only.

- `create`, `inspect` and `restore`, full or `--keys-only`
- `--merge` adds keys to existing stores, `--force` replaces them. Both move the old data aside
- A restore is all or nothing, also when it is killed halfway
- `--age`, `--gpg`, and `-` for stdin and stdout
- `--platform-dir` and `--signing-dir`
