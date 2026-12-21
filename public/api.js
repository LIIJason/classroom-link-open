export function messageId() {
  const provider = globalThis.crypto;
  if (provider?.randomUUID) return provider.randomUUID();
  if (!provider?.getRandomValues) throw new Error('无法生成消息编号，请使用新版浏览器通过 HTTPS 访问。');
  return Array.from(provider.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2,'0')).join('');
}

export async function api(path, body, options = {}) {
  const binary = body instanceof Blob;
  const response = await fetch(`/api${path}`, {
    method: options.method ?? (body ? 'POST' : 'GET'),
    headers: { 'Content-Type': binary ? body.type : 'application/json', 'X-Classroom-Request': '1', ...options.headers },
    body: body ? (binary ? body : JSON.stringify(body)) : undefined,
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.message ?? '请求失败');
    error.status = response.status;
    error.code = result.code;
    throw error;
  }
  return result;
}
