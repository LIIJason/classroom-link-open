const list=document.querySelector('#download-list'),state=document.querySelector('#download-state');
try {
  const response=await fetch('/api/releases'),result=await response.json();if(!response.ok)throw new Error('无法读取版本');
  const releases = result.releases.filter(({ version }) => {
    const [major, minor, patch] = version.split('.').map(Number);
    return (major === 0 && minor === 2 && patch >= 28) || major > 0 || minor > 4 || (minor === 4 && patch >= 12);
  });
  state.hidden=releases.length>0;
  if(!releases.length)state.textContent='安装包尚未发布，请联系平台管理员。';
  for(const release of releases){
    const card=document.createElement('article');card.className='panel';
    const title=document.createElement('h2');title.textContent='版本 '+release.version;
    const signer=document.createElement('small');signer.textContent=release.publisher.verified?'Windows 发布者签名有效 · '+release.publisher.subject:'Windows 可能提示「未知发布者」。';
    const notes=document.createElement('p');notes.textContent=release.notes;
    const link=document.createElement('a');link.className='button';link.href='/api/downloads/'+encodeURIComponent(release.version);link.textContent='下载 Windows x64 安装包 · '+(release.bytes/1024**2).toFixed(1)+' MB';
    const download=document.createElement('p');download.append(link);
    const signingNote=document.createElement('p');signingNote.append(signer);

    const details=document.createElement('details');
    const summary=document.createElement('summary');summary.textContent='安装包校验';
    const hashLabel=document.createElement('label');hashLabel.textContent='SHA-256';
    const hash=document.createElement('textarea');hash.readOnly=true;hash.rows=2;hash.dir='ltr';hash.value=release.sha256;hashLabel.append(hash);
    const copy=document.createElement('button');copy.type='button';copy.className='secondary small';copy.textContent='复制校验值';
    const copyStatus=document.createElement('small');copyStatus.setAttribute('role','status');
    const actions=document.createElement('div');actions.className='actions';
    const manifest=document.createElement('a');manifest.href='/api/releases/'+encodeURIComponent(release.version)+'/manifest';manifest.textContent='查看已签发布清单';
    copy.onclick=async()=>{
      try {
        await navigator.clipboard.writeText(hash.value);
        copyStatus.textContent='已复制校验值。';
      } catch {
        hash.focus();
        hash.select();
        copyStatus.textContent='已选中，请手动复制。';
      }
    };
    actions.append(copy,manifest,copyStatus);
    const hint=document.createElement('p');hint.textContent='在 PowerShell 运行 Get-FileHash "安装包路径" -Algorithm SHA256，然后比对 Hash。Windows 发布者签名由系统单独检查。';
    details.append(summary,hashLabel,actions,hint);
    card.append(title,download,signingNote,notes,details);list.append(card);
  }
}catch {state.hidden=false;state.textContent='暂时无法读取下载信息，请稍后刷新。';}
