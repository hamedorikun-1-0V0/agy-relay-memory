// Only read the exact local output.txt named by a host header. Never follow
// a link from an arbitrary payload or a quoted message. Preserve the preview.
import {readFileSync,realpathSync} from 'node:fs'
import {join,relative} from 'node:path'
import {core,digest,failure} from './source.mjs'
const head="The tool's output was truncated due to being too long. You can find the full output in a file at "
const saved='The output was large and was saved to: '
const marker='Here is a preview with the middle of the output truncated:\n'
const normalized=s=>s.replaceAll('\\','/')
const samePath=(a,b)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b

export function attachment(item,ownerStep) {
  if(!Number.isSafeInteger(ownerStep)||ownerStep<0)return null
  let body=item.value
  if(item.field==='terminal') {
    const prefix='Task id "'+item.taskId+'" finished with result:\n'
    if(!body.startsWith(prefix))return null
    body=body.slice(prefix.length)
  } else if(item.field==='output')body=body.replace(/^(?:(?:Created|Completed) At:[^\r\n]*\r?\n)*/,'')
  else return null
  const tag=body.startsWith(head)?head:body.startsWith(saved)?saved:null
  if(!tag)return null
  const url=body.slice(tag.length).split(/\r?\n/,1)[0].replace(/\.$/,'')
  const local=join(item.sid,'.system_generated','steps',String(ownerStep),'output.txt')
  const file=join(core.BRAIN_DIR,local)
  const expectedUrl='file:///'+normalized(file).replace(/^\/+/,'')
  if(!samePath(url,expectedUrl))return null
  return {step:ownerStep,hasPreview:tag===head}
}

export function readAttachment(parent) {
  const info=parent.file
  if(!info || !/^[0-9a-f-]{36}$/.test(parent.sid)||!Number.isSafeInteger(info.step))throw Error('该步没有已核对位置的外部输出')
  const relPath=join(parent.sid,'.system_generated','steps',String(info.step),'output.txt')
  let target,brainRoot
  try {
    target=realpathSync(join(core.BRAIN_DIR,relPath))
    brainRoot=realpathSync(core.BRAIN_DIR)
  } catch (err) {
    if (err?.code==='ENOENT') failure('NO_ARTIFACT','外部输出文件不存在或已被清理')
    throw err
  }
  if(!samePath(relative(brainRoot,target),relPath))throw Error('外部文件位置不一致')
  const bytes=readFileSync(target)
  const value=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)
  let verification='location-only'
  if(info.hasPreview) {
    const at=parent.value.indexOf(marker)
    let sample=parent.value.slice(at+marker.length)
    if(parent.field==='terminal')sample=sample.replace(/\nLog: file:\/\/\/[^\r\n]+\.log\s*$/,'')
    const found=[...sample.matchAll(/\n<truncated (\d+) of (\d+) bytes from the middle of the output>\n/g)]
    const valid=found.filter(m=>{
      const left=sample.slice(0,m.index),right=sample.slice(m.index+m[0].length)
      return left&&right&&value.startsWith(left)&&value.endsWith(right)&&Number(m[2])===bytes.length&&
        bytes.length-Buffer.byteLength(left)-Buffer.byteLength(right)===Number(m[1])
    })
    if(at<0||valid.length!==1)throw Error('外部输出与预览或字节数不符，请分别核对，未替换正文')
    verification='both-ends-and-byte-count'
  }
  return {value,bytes:bytes.length,hash:digest(bytes),verification,ownerStep:info.step}
}
