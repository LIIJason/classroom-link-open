function platformOrigin(value) {
  const url = new URL(value);
  const localHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
  if ((!localHttp && url.protocol !== 'https:') || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('请输入 HTTPS 平台地址，本机测试支持 localhost');
  }
  return url.origin;
}

module.exports = { platformOrigin };
