/** Sends the engine's Rust log records to `logger` at its level, tagged `module: yowtech-voip`. */
export function forwardEngineLogs(wasm, logger) {
    if (!logger)
        return wasm.setVoipLogger(undefined, 'silent');
    const target = logger.child?.({ module: 'yowtech-voip' }) ?? logger;
    wasm.setVoipLogger((level, origin, message) => {
        target[level]?.({ target: origin }, message);
    }, logger.level ?? 'info');
}
let ready;
/**
 * Loads the calling engine once. Node reads the file; browsers and bundlers fetch it. The glue is
 * imported here rather than at module load, so code that injects a fake engine (the tests) never
 * needs the generated `pkg/`. A failed load is forgotten, so the next call retries it.
 */
export function loadEngine() {
    if (ready)
        return ready;
    const loading = (async () => {
        const wasm = await import('./pkg/yowtech_voip.js');
        const url = new URL('./pkg/yowtech_voip_bg.wasm', import.meta.url);
        // The published package ships the engine as gzipped base64 text
        // chunks (yowtech_voip_bg.wasm.gz.b64.0, .1, ...) so the repo stays
        // text-only; a raw .wasm next to them (local builds) is used when
        // present.
        const chunkUrl = (i) => new URL(`./pkg/yowtech_voip_bg.wasm.gz.b64.${i}`, import.meta.url);
        if (url.protocol === 'file:') {
            const { readFile } = await import('node:fs/promises');
            try {
                wasm.initSync({ module: await readFile(url) });
            }
            catch (err) {
                if (err?.code !== 'ENOENT')
                    throw err;
                let text = '';
                for (let i = 0;; i++) {
                    try {
                        text += await readFile(chunkUrl(i), 'utf8');
                    }
                    catch (chunkErr) {
                        if (chunkErr?.code === 'ENOENT' && i > 0)
                            break;
                        throw chunkErr;
                    }
                }
                const { gunzipSync } = await import('node:zlib');
                wasm.initSync({ module: gunzipSync(Buffer.from(text, 'base64')) });
            }
        }
        else {
            try {
                await wasm.default({ module_or_path: url });
            }
            catch {
                let text = '';
                for (let i = 0;; i++) {
                    const res = await fetch(chunkUrl(i));
                    if (!res.ok) {
                        if (i > 0)
                            break;
                        throw new Error(`voip engine chunk ${i}: HTTP ${res.status}`);
                    }
                    text += await res.text();
                }
                const binary = atob(text.replace(/\s+/g, ''));
                const gz = new Uint8Array(binary.length);
                for (let i = 0; i < binary.length; i++)
                    gz[i] = binary.charCodeAt(i);
                const stream = new Blob([gz]).stream().pipeThrough(new DecompressionStream('gzip'));
                const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
                wasm.initSync({ module: bytes });
            }
        }
        return wasm;
    })();
    ready = loading;
    loading.catch(() => {
        if (ready === loading)
            ready = undefined;
    });
    return loading;
}
