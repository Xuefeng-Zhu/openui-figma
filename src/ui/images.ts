export async function loadImage(source: string): Promise<Uint8Array | null> {
  try {
    const embedded = /^data:image\/(?:png|jpe?g|gif);base64,([\s\S]+)$/i.exec(source);
    if (embedded) return Uint8Array.from(atob(embedded[1]), (byte) => byte.charCodeAt(0));
    const url = new URL(source);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
    const response = await fetch(url.href, { credentials: "omit", referrerPolicy: "no-referrer" });
    return response.ok ? new Uint8Array(await response.arrayBuffer()) : null;
  } catch {
    return null;
  }
}
