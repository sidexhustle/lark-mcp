export function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/`/g, "&#96;");
}

export function layout(
  title: string,
  body: string,
  opts: { csrf?: string; bodyClass?: string } = {},
): string {
  const csrf = opts.csrf !== undefined
    ? `\n  <meta name="csrf" content="${esc(opts.csrf)}">`
    : "";
  const bodyClass = opts.bodyClass ? ` class="${esc(opts.bodyClass)}"` : "";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  ${csrf.trimStart()}
  <title>${esc(title)}</title>
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/app.css">
  <script src="/app.js" defer></script>
</head>
<body${bodyClass}>
${body}
</body>
</html>`;
}
