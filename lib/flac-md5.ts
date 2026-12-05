/** Restore STREAMINFO after a metadata-only remux. Never use after audio conversion. */
export async function restoreFlacMd5(output: Blob, original: ArrayBuffer): Promise<Blob | null> {
    const source = new Uint8Array(original, 0, Math.min(42, original.byteLength));
    const target = new Uint8Array(await output.slice(0, 42).arrayBuffer());
    const valid = (header: Uint8Array) => header.length === 42
        && header[0] === 102 && header[1] === 76 && header[2] === 97 && header[3] === 67
        && (header[4] & 127) === 0 && header[5] === 0 && header[6] === 0 && header[7] === 34;
    if (!valid(source) || !valid(target)) return null;
    // Sample rate, channel count, bit depth and total samples must be unchanged.
    if (!source.slice(18, 26).every((byte, i) => byte === target[18 + i])) return null;
    const digest = source.slice(26, 42);
    if (!digest.some(byte => byte !== 0)) return null;
    return new Blob([output.slice(0, 26), digest, output.slice(42)], { type: 'audio/flac' });
}
