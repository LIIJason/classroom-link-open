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
