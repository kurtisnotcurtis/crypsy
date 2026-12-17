/**
 * Browser-side self-contained `Crypsy-Portable.html` bundler and cloud-folder README provisioning.
 */

export const PORTABLE_HTML_FILENAME = 'Crypsy-Portable.html';
const README_FILENAME = 'README-CRYPSY.txt';

let cleanPortableTemplateHtml: string | null = null;

/**
 * Captures the initial pristine standalone portable HTML before any user data is rendered.
 * Must be called once on startup before `initVault()`.
 */
export function captureCleanPortableTemplate(): void {
  if (typeof document === 'undefined') return;
  const hasExternalCss = Boolean(document.querySelector('link[rel="stylesheet"][href="styles.css"]'));
  const hasExternalJs = Boolean(document.querySelector('script[src="dist/app.bundle.js"]'));
  const hasInlineCss = Array.from(document.querySelectorAll('style')).some(
    (s) => (s.textContent?.length ?? 0) > 500
  );
  if (!hasExternalCss && !hasExternalJs && hasInlineCss) {
    cleanPortableTemplateHtml = '<!DOCTYPE html>\n' + document.documentElement.outerHTML;
  }
}

async function computeScriptSha256Csp(scriptBody: string): Promise<string> {
  const bytes = new TextEncoder().encode(scriptBody);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const arr = new Uint8Array(digest);
  let binary = '';
  for (const b of arr) binary += String.fromCharCode(b);
  return `'sha256-${btoa(binary)}'`;
}

/**
 * Assembles a single self-contained HTML file right in the browser
 * so users can drop `Crypsy-Portable.html` into their cloud drive even without Node.js.
 */
export async function buildSelfContainedHtmlInBrowser(): Promise<string> {
  const linkRegex = /<link\s+rel="stylesheet"\s+href="styles\.css"\s*\/?>/i;
  const scriptRegex = /<script\s+src="dist\/app\.bundle\.js"><\/script>/i;

  // 1. Prefer the prebuilt portable file when served over HTTP/HTTPS (single source of truth)
  try {
    const portableRes = await fetch(PORTABLE_HTML_FILENAME).then((r) => (r.ok ? r.text() : ''));
    if (
      portableRes &&
      !linkRegex.test(portableRes) &&
      !scriptRegex.test(portableRes) &&
      /<style>[\s\S]*<\/style>/i.test(portableRes)
    ) {
      return portableRes;
    }
  } catch {
    // Expected on file:// where fetch() is blocked by CORS
  }

  // 2. Fallback: assemble from modular dev assets with SHA-256 CSP hash (no 'unsafe-inline' script)
  try {
    const [htmlRes, cssRes, bundleRes] = await Promise.all([
      fetch(window.location.href).then((r) => (r.ok ? r.text() : '')),
      fetch('styles.css').then((r) => (r.ok ? r.text() : '')),
      fetch('dist/app.bundle.js').then((r) => (r.ok ? r.text() : '')),
    ]);

    if (cssRes && bundleRes) {
      let baseHtml = htmlRes && linkRegex.test(htmlRes) && scriptRegex.test(htmlRes) ? htmlRes : '';
      if (!baseHtml) {
        for (const candidate of ['app.html', 'index.html']) {
          const text = await fetch(candidate).then((r) => (r.ok ? r.text() : '')).catch(() => '');
          if (text && linkRegex.test(text) && scriptRegex.test(text)) {
            baseHtml = text;
            break;
          }
        }
      }
      if (baseHtml) {
        const inlineScriptBody = `\n${bundleRes}\n`;
        const scriptHash = await computeScriptSha256Csp(inlineScriptBody);
        return baseHtml
          .replace(/<link\s+rel="manifest"\s+href="\.\/manifest\.webmanifest"\s*\/?>\s*\r?\n?/i, '')
          .replace(/script-src\s+'self'/, `script-src ${scriptHash}`)
          .replace(linkRegex, () => `<style>\n${cssRes}\n</` + 'style>')
          .replace(scriptRegex, () => `<script>${inlineScriptBody}</` + 'script>');
      }
    }
  } catch {
    // Expected on file:// where fetch() is blocked by CORS
  }

  // 3. When running from an already self-contained Crypsy-Portable.html over file://,
  // return the pristine startup template captured before any vault data was decrypted.
  if (cleanPortableTemplateHtml) {
    return cleanPortableTemplateHtml;
  }

  throw new Error(
    'Cannot bundle Crypsy-Portable.html when index.html is opened directly via file:// (browser blocks reading styles.css). Open Crypsy-Portable.html directly, or copy Crypsy-Portable.html to your cloud folder.'
  );
}

/**
 * Writes `README-CRYPSY.txt` and optionally a self-contained `Crypsy-Portable.html`
 * into the provided cloud directory handle.
 */
export async function writeCloudFolderAssets(
  dirHandle: FileSystemDirectoryHandle,
  vaultFilename: string,
  includePortableHtml = true
): Promise<boolean> {
  const readmeText = [
    '===================================================================',
    '  CRYPSY — TRANSPARENTLY ENCRYPTED CLOUD VAULT',
    '===================================================================',
    '',
    'This folder is managed by Crypsy and synced via your cloud provider.',
    '',
    'FILES IN THIS FOLDER:',
    `  1. ${vaultFilename}`,
    '     Your encrypted notes & tags payload (Cipher: AES-256-GCM,',
    '     Key Derivation: PBKDF2-SHA256, 600,000 iterations).',
    '     Do NOT delete or manually edit this file.',
    '',
    `  2. ${PORTABLE_HTML_FILENAME} (optional)`,
    '     Self-contained portable Crypsy web application.',
    '     SECURITY NOTE: Client-side encryption protects vault confidentiality',
    '     against cloud readers, not against an attacker who can modify files',
    '     in this folder. On untrusted/shared folders, prefer opening a locally',
    '     verified copy of Crypsy-Portable.html (checked against SHA256SUMS.txt',
    '     from GitHub Releases) rather than executing an HTML file from the folder.',
    '',
    `Provisioned at: ${new Date().toISOString()}`,
    '===================================================================',
  ].join('\r\n');

  const readmeHandle = await dirHandle.getFileHandle(README_FILENAME, {
    create: true,
  });
  const readmeWritable = await readmeHandle.createWritable();
  await readmeWritable.write(readmeText);
  await readmeWritable.close();

  if (includePortableHtml) {
    const portableHtml = await buildSelfContainedHtmlInBrowser();
    const htmlHandle = await dirHandle.getFileHandle(PORTABLE_HTML_FILENAME, {
      create: true,
    });
    const htmlWritable = await htmlHandle.createWritable();
    await htmlWritable.write(portableHtml);
    await htmlWritable.close();
  }

  return true;
}
