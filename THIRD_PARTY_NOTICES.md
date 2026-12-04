# Third-party notices

Fieldbook's own code is under the MIT licence in `LICENSE`. It also contains text copied from the project below,
whose licence asks that its copyright and permission notice go with every copy.

## DeepSeek Harness

- **Project:** [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`)
- **Copied from:** version 0.2.2-rc.5, npm package `@deepseek-ai/dsh-web-app`, file `presets/standard.patch.yml`
- **What Fieldbook copies:** the instructions for plan mode (the `section` of that file's `plan-mode` row), word for
  word, as `PLAN_MODE_SECTION` in `shared/src/presets.ts`. Fieldbook's agent presets give them to dsh's plan-mode
  plugin, which has no text of its own.

- **Also copied, for tests only:** eight of its recorded sessions (`session.v4.jsonl` files from `snapshots/` in its
  source at the tag `dsh-v0.2.2-rc.5`), unchanged, in `extension/test/fixtures/dsh/`. The extension's tests read them;
  the extension does not carry them.

DeepSeek Harness itself is not part of this repository: setup installs it from npm at the version in `pin/`, and
that copy carries its own licence files.

```text
MIT License

Copyright (c) 2026 DeepSeek

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
