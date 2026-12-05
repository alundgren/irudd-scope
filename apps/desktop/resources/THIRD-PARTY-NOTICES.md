# Third-party notices

Scope's shared desktop tokens derive theme values from Excalidraw's
[theme source](https://github.com/excalidraw/excalidraw/blob/afed9e6e27dd1cd5cc52857a405f7bea5312d813/packages/excalidraw/css/theme.scss).
The source is pinned to commit `afed9e6e27dd1cd5cc52857a405f7bea5312d813`.

The interface uses system fonts. The Excalidraw dependency supplies its editor
fonts, which the desktop build copies from the installed package. Keep the
package's font licenses with any redistributed desktop build.

Prototype frames load `@ui-sdk/core` and `@ui-sdk/web`, Copyright 2026 Vercel,
Inc., under the Apache License 2.0. The desktop build bundles them into
`renderer/ui-sdk/` and copies their documentation into `ui-sdk-docs/`, with the
packages' license file beside each.

## Excalidraw theme values

```text
MIT License

Copyright (c) 2020 Excalidraw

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
