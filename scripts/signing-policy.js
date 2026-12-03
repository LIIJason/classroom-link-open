export function signingIdentity(environment){
  const certificateSha1=environment.CLASSROOM_CERT_THUMBPRINT?.replace(/\s/g,'').toUpperCase();
  const certificateFile=environment.WIN_CSC_LINK||environment.CSC_LINK;
  if(!certificateSha1&&!certificateFile)throw new Error('缺少真实签名凭据：请先办理个人代码签名证书，再接入Windows证书存储或本地PFX；不要把密码发到聊天中。');
  if(certificateSha1&&certificateFile)throw new Error('证书存储与PFX只能选择一种，避免使用错误的签名身份。');
  const expectedThumbprint=(environment.CLASSROOM_PUBLISHER_THUMBPRINT||certificateSha1)?.replace(/\s/g,'').toUpperCase();
  if(!expectedThumbprint||!/^[A-F0-9]{40}$/.test(expectedThumbprint)||(certificateSha1&&!/^[A-F0-9]{40}$/.test(certificateSha1)))throw new Error('请提供真实证书的40位SHA1指纹CLASSROOM_PUBLISHER_THUMBPRINT。指纹用于选择证书，文件签名摘要仍使用SHA256。');
  if(certificateSha1&&certificateSha1!==expectedThumbprint)throw new Error('选择的证书与预期发布者指纹不一致。');
  const timestampUrl=environment.CLASSROOM_TIMESTAMP_URL||'http://timestamp.digicert.com';
  let url;try{url=new URL(timestampUrl);}catch{throw new Error('无效时间戳服务地址');}
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.hash)throw new Error('无效时间戳服务地址');
  return {certificateSha1,certificateFile,expectedThumbprint,timestampUrl};
}
export function assertSignedArtifact(publisher,expectedThumbprint,label){
  if(!publisher.verified||publisher.status!=='Valid')throw new Error(label+'：Windows签名验证未通过，禁止发布');
  if(publisher.thumbprint?.toUpperCase()!==expectedThumbprint.toUpperCase())throw new Error(label+'：签名发布者与预期证书不一致');
  if(!publisher.codeSigning)throw new Error(label+'：证书未声明代码签名用途');
  if(!publisher.timestamped)throw new Error(label+'：缺少签名时间戳，禁止发布');
  return publisher;
}
