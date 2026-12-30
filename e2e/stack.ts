/** A real, isolated SeedAgent process + built browser client. No product data or API mocks. */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, relative, isAbsolute, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { BrowserContext, Page } from '@playwright/test'

const agentId = 'e2e-agent'
const providerId = 'e2e-provider'
const modelId = 'e2e-model'
const workerModelId = 'e2e-worker-model'
const supportedModels = new Set([modelId, workerModelId])
const extensions = ['project-runtime','familiar','deliverables','subagents','hooks','scheduler','web-search','web-fetch','audio-gen','spaces','browser']
const delay = (ms:number) => new Promise<void>(r=>setTimeout(r,ms))
const token = () => randomBytes(32).toString('base64url')
const json = (res:ServerResponse, data:unknown, status=200) => {
    res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(data))
}
function listen(server:ReturnType<typeof createServer>):Promise<number> {
    return new Promise((resolve,reject)=>{
        server.once('error',reject)
        server.listen(0,'127.0.0.1',()=>{server.removeListener('error',reject);resolve((server.address() as {port:number}).port)})
    })
}
function closeServer(server:ReturnType<typeof createServer>):Promise<void> {
    return new Promise(resolve=>{server.close(()=>resolve());server.closeAllConnections()})
}
export interface E2EModelCall {
    model:string
    prompt:string
    stream:boolean
}
async function modelProvider(feedResearchFixture:boolean,interactionFixture:boolean,feedPublishedDay:string){
    let requests=0
    const feedRuns=new Map<string,boolean>()
    const contexts:string[]=[]
    const calls:E2EModelCall[]=[]
    let overflowSent=false, summaryAttempts=0
    const server=createServer(async(req:IncomingMessage,res:ServerResponse)=>{
        try {
            if(req.method==='GET'&&req.url==='/v1/models')return json(res,{object:'list',data:[
                {id:modelId,object:'model',created:0,owned_by:'e2e'},
                {id:workerModelId,object:'model',created:0,owned_by:'e2e'},
            ]})
            if(req.method!=='POST'||req.url!=='/v1/chat/completions')return json(res,{error:'Unexpected E2E model endpoint'},404)
            let data=''
            for await (const chunk of req) {data+=chunk; if(data.length>2*1024*1024)return json(res,{error:'E2E model request too large'},413)}
            const body=JSON.parse(data)
            const requestedModel=typeof body.model==='string'?body.model:''
            if(!supportedModels.has(requestedModel))return json(res,{error:'Unexpected E2E model'},400)
            requests++
            const messages:Array<{role?:string;content?:unknown;tool_calls?:unknown[]}>=Array.isArray(body.messages)?body.messages:[]
            // Real provider payload for assertions; only synthetic isolated fixture data.
            // Title generation can also stream, so preserve the isolated request contexts.
            contexts.push(messages.filter(m=>m.role==='system'||m.role==='developer').map(m=>
                typeof m.content==='string'?m.content:JSON.stringify(m.content??'')).join('\n'))
            const lastIndex=messages.findLastIndex(m=>m.role==='user')
            const last=messages[lastIndex]?.content
            const prompt=typeof last==='string'?last:Array.isArray(last)?last.filter(p=>p.type==='text').map(p=>p.text).join('\n'):''
            calls.push({model:requestedModel,prompt,stream:Boolean(body.stream)})
            let content='E2E reply: '+prompt+'\n\n[Workspace guide](docs/guide.md)'
            const id='chatcmpl-e2e-'+requests, created=Math.floor(Date.now()/1000)
            const trimmedPrompt=prompt.trim()
            if(trimmedPrompt==='E2E CHILD TRIGGER COMPACTION'&&!overflowSent){
                overflowSent=true
                return json(res,{error:{message:'prompt is too long',type:'invalid_request_error',code:'context_length_exceeded'}},400)
            }
            // Match the child's transcript, not parent compactions that quote the same task in a report.
            if(prompt.startsWith('<conversation>\n[User]: Task: E2E compactable background task\n')){
                if(++summaryAttempts===1)return json(res,{error:{message:'Service unavailable',type:'server_error'}},503)
                content='E2E summary of the compactable background task'
            }
            const canCallSubagent=Array.isArray(body.tools)&&body.tools.some((t:{function?:{name?:string}})=>t.function?.name==='subagent')&&
                !messages.slice(lastIndex+1).some(m=>m.role==='tool'||m.tool_calls?.length)
            let action: {name:string; args:Record<string,unknown>} | undefined = canCallSubagent ? (
                trimmedPrompt==='E2E SPAWN BACKGROUND' ? {name:'subagent',args:{
                    mode:'background',action:'spawn',agent:{name:'E2E Worker',systemPrompt:'Deterministic isolated worker; answer plainly.'},
                    name:'e2e-worker',message:'E2E isolated background task',
                }} : trimmedPrompt==='E2E SPAWN COMPACTABLE WORKER' ? {name:'subagent',args:{
                    mode:'background',action:'spawn',agent:{name:'E2E Compactable Worker',systemPrompt:'Deterministic isolated worker; answer plainly.'},
                    name:'compactable-worker',message:'E2E compactable background task',
                }} : trimmedPrompt==='E2E MODEL POOL FG ALIAS' ? {name:'subagent',args:{
                    mode:'foreground',action:'spawn',agent:{name:'E2E Pool Foreground',systemPrompt:'Deterministic isolated foreground worker; answer plainly.',model:'builder'},
                    message:'E2E foreground alias task',
                }} : trimmedPrompt==='E2E MODEL POOL FG INHERIT' ? {name:'subagent',args:{
                    mode:'foreground',action:'spawn',agent:{name:'E2E Pool Inherit',systemPrompt:'Deterministic isolated inherit worker; answer plainly.'},
                    message:'E2E foreground inherit task',
                }} : trimmedPrompt==='E2E MODEL POOL BG ALIAS' ? {name:'subagent',args:{
                    mode:'background',action:'spawn',agent:{name:'E2E Pool Background',systemPrompt:'Deterministic isolated background worker; answer plainly.',model:'builder'},
                    name:'pool-worker',message:'E2E background alias task',
                }} : trimmedPrompt==='E2E MODEL POOL INVALID' ? {name:'subagent',args:{
                    mode:'foreground',action:'spawn',agent:{name:'E2E Pool Invalid',systemPrompt:'Deterministic isolated invalid worker; answer plainly.',model:'nonexistent-model'},
                    message:'E2E invalid model task',
                }} : undefined
            ) : undefined
            // Exercise actual model request tool schemas and native discovery, not merely the catalog metadata.
            if(trimmedPrompt==='E2E DISCOVER SPACE APP') {
                const names=new Set<string>((Array.isArray(body.tools)?body.tools:[]).flatMap((t:{function?:{name?:string}})=>t.function?.name?[t.function.name]:[]))
                const results=messages.slice(lastIndex+1).filter(m=>m.role==='tool')
                const validCore=['tool_search','web_search','web_fetch','subagent'].every(name=>names.has(name))
                const hidden=['space_data','terminal_list','schedule_task','generate_sound'].every(name=>!names.has(name))
                const fail=()=>{content='E2E TOOL DISCOVERY FAILED: '+Array.from(names).join(',')}
                if(!validCore || !hidden) fail()
                else if(results.length===0 && !names.has('space_app')) action={name:'tool_search',args:{query:'space_app',limit:1}}
                else if(results.length===1 && names.has('space_app') && JSON.stringify(results[0].content).includes('space_app')) action={name:'space_app',args:{action:'list'}}
                else if(results.length===2 && names.has('space_app')) {
                    const result=results[1].content
                    try {
                        const resultText=typeof result==='string'?result:Array.isArray(result)?result.filter(p=>p.type==='text').map(p=>p.text).join('\n'):''
                        const listed=JSON.parse(resultText)
                        if(Array.isArray(listed.apps) && listed.apps.length===0) content+='\n\nE2E native discovery complete'
                        else fail()
                    } catch { fail() }
                } else fail()
            }
            if(trimmedPrompt==='E2E BROWSER DEFAULT OPEN'){
                const names=new Set<string>((Array.isArray(body.tools)?body.tools:[]).flatMap((t:{function?:{name?:string}})=>t.function?.name?[t.function.name]:[]))
                const results=messages.slice(lastIndex+1).filter(m=>m.role==='tool')
                const values=results.map(m=>typeof m.content==='string'?m.content:Array.isArray(m.content)?m.content.filter(p=>p.type==='text').map(p=>p.text).join('\n'):'').map(text=>{try{return JSON.parse(text)}catch{return undefined}})
                const listing=values.find(value=>Array.isArray(value?.profiles)&&typeof value?.defaultProfileId==='string')
                const opened=values.find(value=>typeof value?.taskId==='string')
                if(!names.has('browser')&&names.has('tool_search')&&!results.length)action={name:'tool_search',args:{query:'browser',limit:1}}
                else if(names.has('browser')&&!listing&&results.length<=1)action={name:'browser',args:{action:'list'}}
                else if(listing&&!opened&&results.length<=2&&listing.profiles.length===1&&listing.profiles.every((p:Record<string,unknown>)=>Object.keys(p).sort().join(',')==='id,name')&&listing.profiles[0].id===listing.defaultProfileId)action={name:'browser',args:{action:'open'}}
                else content=opened?.state==='running'?'E2E browser default opened':'E2E browser default open failed'
            }
            const browserPrompt=/^E2E BROWSER LOGIN ([A-Za-z0-9_-]+) (http:\/\/127\.0\.0\.1:[0-9]+\/login)$/.exec(trimmedPrompt)
            if(browserPrompt){
                const names=new Set<string>((Array.isArray(body.tools)?body.tools:[]).flatMap((t:{function?:{name?:string}})=>t.function?.name?[t.function.name]:[]))
                const results=messages.slice(lastIndex+1).filter(m=>m.role==='tool')
                const values=results.map(m=>typeof m.content==='string'?m.content:Array.isArray(m.content)?m.content.filter(p=>p.type==='text').map(p=>p.text).join('\n'):'')
                const parsed=values.map(text=>{try{return JSON.parse(text)}catch{return undefined}})
                const task=parsed.find(value=>typeof value?.taskId==='string')
                const previous=parsed.at(-1)
                const calls=messages.slice(lastIndex+1).filter(m=>m.role==='assistant').flatMap(m=>m.tool_calls??[])
                const invoked=(name:string)=>calls.some(c=>{try{return JSON.parse((c as {function:{arguments:string}}).function.arguments).action===name}catch{return false}})
                const submit=Array.isArray(previous?.elements)&&previous.elements.find((el:{role:string;text:string})=>el.role==='button'&&el.text==='Sign in')
                const alreadyWaited=invoked('wait')
                if(!names.has('browser')&&names.has('tool_search')&&!results.length)action={name:'tool_search',args:{query:'browser',limit:1}}
                else if(names.has('browser')&&!task&&results.length<=1)action={name:'browser',args:{action:'open',profileId:browserPrompt[1],url:browserPrompt[2]}}
                else if(task&&!alreadyWaited&&!invoked('snapshot'))action={name:'browser',args:{action:'snapshot',taskId:task.taskId}}
                else if(task&&!alreadyWaited&&previous?.loginTargets?.usernameRefs?.length===1&&previous?.loginTargets?.passwordRefs?.length===1)action={name:'browser',args:{action:'wait',taskId:task.taskId,mode:'login',tabId:previous.tabId,epoch:previous.epoch,usernameRef:previous.loginTargets.usernameRefs[0],passwordRef:previous.loginTargets.passwordRefs[0]}}
                else if(values.some(v=>v.includes('synthetic-fixture-password')||v.includes('synthetic-fixture-user')))content='E2E unexpected credential in tool result'
                else if(task&&previous?.control==='agent'&&Array.isArray(previous.filled)&&previous.filled.includes('username')&&previous.filled.includes('password')&&previous.submitted===false&&previous.next==='snapshot'&&previous.outcome==='completed')action={name:'browser',args:{action:'snapshot',taskId:task.taskId}}
                else if(task&&submit&&!invoked('click'))action={name:'browser',args:{action:'click',taskId:task.taskId,tabId:previous.tabId,epoch:previous.epoch,ref:submit.ref}}
                else if(task&&invoked('click')&&previous?.taskId===task.taskId&&previous.control==='agent'&&results.length<8)action={name:'browser',args:{action:'snapshot',taskId:task.taskId}}
                else content=invoked('click')&&previous?.text==='Synthetic account signed in'?'E2E browser login verified':'E2E browser login incomplete'
            }
            if(feedResearchFixture && trimmedPrompt.includes('[feed:research]')){
                const names=new Set<string>((Array.isArray(body.tools)?body.tools:[]).flatMap((t:{function?:{name?:string}})=>t.function?.name?[t.function.name]:[]))
                const results=messages.slice(lastIndex+1).filter(m=>m.role==='tool')
                // The durable research nonce is stable across provider retries.
                const runId=/\[feed:research\] (feed:[a-f0-9-]{36}(?::\d+)?)/i.exec(trimmedPrompt)?.[1]
                if(!runId)throw Error('E2E Feed research nonce missing')
                if(trimmedPrompt.includes('E2E own Agent rendering project')||trimmedPrompt.includes('Recent topic hints'))throw Error('Unexpected session title in Feed research')
                const firstRequest=!feedRuns.has(runId)
                if(firstRequest)feedRuns.set(runId,feedRuns.size>0)
                const illustrated=feedRuns.get(runId)===true
                // Hold a later round open once to exercise changes during active research.
                if(firstRequest&&illustrated)await new Promise(resolve=>setTimeout(resolve,3500))
                const url=illustrated?'https://example.com/e2e-feed-illustrated':'https://example.com/e2e-feed-article'
                const resultText=results.map(m=>typeof m.content==='string'?m.content:Array.isArray(m.content)?m.content.filter(p=>p.type==='text').map(p=>p.text).join('\n'):'').join('\n')
                // Stop as soon as one submission was accepted; never repeat feed_submit within a round.
                const pageId=/"sourceItemId":"(page\/[a-z0-9_-]+)"/i.exec(trimmedPrompt)?.[1]
                if(names.has('feed_recommend_sources')){
                    if(names.size!==3||!names.has('fixture_public_search')||!names.has('feed_read'))throw Error('Unexpected recommendation tools')
                    if(!results.length)action={name:'fixture_public_search',args:{query:'Raster rendering comparison'}}
                    else if(results.length===1&&resultText.includes('https://example.com/e2e-feed-article'))action={name:'feed_recommend_sources',args:{sources:[{name:'Raster comparisons',kind:'ai',target:'https://example.com/e2e-feed-article',instruction:'提取渲染对比结果'}]}}
                    else content='E2E source recommendation complete'
                }else if(trimmedPrompt.includes('E2E practical resource')){
                    if(names.size!==3||!['fixture_public_search','feed_read','feed_submit'].every(name=>names.has(name)))throw Error('Unexpected resource research tools')
                    if(!trimmedPrompt.includes('kind resource')||!trimmedPrompt.includes('supported environment/version'))throw Error('Missing practical research instructions')
                    if(resultText.includes('"staged":true'))content='E2E practical resource complete'
                    else if(!results.length)action={name:'fixture_public_search',args:{query:'Raster rendering comparison'}}
                    else if(results.length===1)action={name:'feed_read',args:{url:'https://example.com/e2e-feed-article'}}
                    else action={name:'feed_submit',args:{coverage:'complete',candidates:[{title:'E2E Practical Resource',summary:'Original rendering comparison and sample.',reason:'Useful for current rendering project.',source:'E2E Synthetic Source',url:'https://example.com/e2e-feed-article',eventKey:'raster-practical-resource',kind:'resource',proof:[{quote:'Synthetic raster fixture: the example compares two measured passes and reports the same output.'}]}]}}
                }else if(pageId){
                    if(names.size!==2||!names.has('feed_read')||!names.has('feed_submit'))throw Error('Unexpected tools for a page-only Feed')
                    if(!trimmedPrompt.includes('提取游戏项目及今日新增 Star')||!trimmedPrompt.includes('Pixel Tools 123 stars today')||!trimmedPrompt.includes('https://example.com/game-tools'))throw Error('Missing Feed extraction input')
                    if(!results.length)action={name:'feed_submit',args:{coverage:'complete',candidates:[{title:'Pixel Tools 今日上榜',summary:'游戏工具今日新增 123 Star。',reason:'游戏开发工具',source:'Daily chart',url:'https://example.com/game-tools',eventKey:'pixel-tools-ranking',kind:'observation',sourceItemId:pageId,proof:[{quote:'Pixel Tools 123 stars today'}]}]}}
                    else content='E2E chart research complete'
                }else if(names.size!==3||!['fixture_public_search','feed_read','feed_submit'].every(name=>names.has(name))){console.error('Feed fixture tool isolation failed:',[...names]);content='E2E feed tool isolation failed'}
                else if(resultText.includes('"staged":true')) content='E2E feed research complete'
                else if(!results.length) action={name:'fixture_public_search',args:{query:'E2E raster fixture'}}
                else if(results.length===1 && names.has('feed_read')) action={name:'feed_read',args:{url}}
                else if(names.has('feed_submit')) action={name:'feed_submit',args:{coverage:illustrated?'partial':'complete',...(illustrated?{message:'E2E private research note: one source returned 403.'}:{}),candidates:[{tags:illustrated?['#Unity','渲染','Game development']:['Raster',' raster ',' 渲染 ',{},'Graphics pipeline'],title:illustrated?'Unity 渲染通道对照示例':'E2E Raster Example',summary:illustrated?'这份 Unity 渲染通道对照示例比较普通渲染与批处理。两种方式的输出一致，可用同一份场景检查渲染结果。测试时依次记录两次渲染的测量值，再对照最终画面，确认输出内容没有变化。以下细节只在展开后显示：样例没有把任何测试结果当作引擎的性能承诺。':'Two measured passes report the same output.',reason:'Useful measured engineering comparison.',source:'E2E Synthetic Source',url,eventKey:illustrated?'e2e-illustrated-fixture':'e2e-raster-fixture',kind:'technical',publishedAt:feedPublishedDay,dateQuote:'Published '+feedPublishedDay,...(illustrated?{imageUrls:['https://example.com/e2e-feed-raster.png','https://example.com/e2e-feed-raster-2.png']}:{}),proof:[{quote:'Synthetic raster fixture: the example compares two measured passes and reports the same output.'}] }]}}
                else content='E2E feed research complete'
            }
            if(interactionFixture){
                const names=new Set<string>((Array.isArray(body.tools)?body.tools:[]).flatMap((t:{function?:{name?:string}})=>t.function?.name?[t.function.name]:[]))
                const results=messages.slice(lastIndex+1).filter(m=>m.role==='tool')
                const called=(name:string)=>messages.slice(lastIndex+1).some(m=>m.tool_calls?.some((call:any)=>call.function?.name===name))
                // 同一提示词可能被宿主追加 <familiar_runtime_context> 等运行时上下文：所有分支
                // 统一先剥离再匹配，避免同一指令因上下文有无而走不同分支。
                const bare=trimmedPrompt.split('<familiar_runtime_context>')[0].trim()
                const writeMatch=/^E2E PERMISSION WRITE (allow|deny|cancel|session|repeat|abort|chat)$/.exec(bare)
                const questions=[
                    {id:'choice',type:'single',text:'Select fixture color',options:[{label:'Blue',value:'blue'},{label:'Red',value:'red'}]},
                    {id:'text',type:'fill',text:'Enter fixture text'},
                ]
                if(writeMatch){
                    const mode=writeMatch[1]
                    if(!called('write') && names.has('write')) action={name:'write',args:{path:'interaction-'+(mode==='repeat'?'session':mode)+'.txt',content:'synthetic approved '+mode}}
                    else content='E2E permission completed '+mode
                }else if(bare==='E2E ASK QUESTION'){
                    if(!called('ask_question') && names.has('ask_question')) action={name:'ask_question',args:{question:'Select a fixture option',options:[{label:'Alpha',value:'alpha'},{label:'Beta',value:'beta'}],allowCustom:true}}
                    else content='E2E question awaiting answer'
                }else if(bare.startsWith('Question answered:')){
                    const answer=JSON.parse(bare.slice('Question answered: '.length))
                    content='E2E question answer received '+answer.panelId
                }else if(bare==='E2E QUESTIONNAIRE'){
                    if(!called('show_questionnaire') && names.has('show_questionnaire'))action={name:'show_questionnaire',args:{title:'Fixture questionnaire',questions}}
                    else content='E2E questionnaire awaiting submission'
                }else if(bare.startsWith('Questionnaire submitted:')){
                    // Grade in place by the submitted panel id with the original questions; echo the raw answers so the
                    // graded panel is identifiable when same-title questionnaires are answered out of order.
                    const submitted=JSON.parse(bare.slice('Questionnaire submitted: '.length)) as {panelId:string;answers:Record<string,string|string[]>}
                    if(!called('show_questionnaire') && names.has('show_questionnaire'))action={name:'show_questionnaire',args:{panelId:submitted.panelId,title:'Fixture questionnaire',questions:questions.map(q=>({...q,result:q.id==='choice'?'Correct fixture choice '+[submitted.answers.choice].flat().join(' '):'Correct fixture text '+submitted.answers.text})),submitted:true,summaryText:'Fixture score: 2/2'}}
                    else content='E2E questionnaire graded'
                }else if(/^E2E MCP ELICIT (accept|decline|cancel|disable-pending|disabled)$/.test(bare)){
                    const tool=[...names].find(name=>name.startsWith('mcp__e2einteraction__')&&name.endsWith('collect'))
                    if(tool && !called(tool))action={name:tool,args:{mode:bare.split(' ').at(-1)}}
                    else if(!tool&&names.has('tool_search')&&results.length===0)action={name:'tool_search',args:{query:'mcp__e2einteraction__collect',limit:1}}
                    else content='E2E MCP completed '+bare.split(' ').at(-1)+' '+(results.map(r=>typeof r.content==='string'?r.content:JSON.stringify(r.content)).find(result=>result.includes('MCP fixture action'))??'unexpected tool result')
                }
            }
            const toolCall=action ? {id:'call-e2e-'+requests,type:'function',function:{name:action.name,arguments:JSON.stringify(action.args)}} : undefined
            if(!body.stream) return json(res,{id,object:'chat.completion',created,model:requestedModel,choices:[{index:0,message:toolCall?{role:'assistant',content:null,tool_calls:[toolCall]}:{role:'assistant',content},finish_reason:toolCall?'tool_calls':'stop'}],usage:{prompt_tokens:5,completion_tokens:10,total_tokens:15}})
            res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache',Connection:'keep-alive'})
            const emit=(delta:unknown,finish_reason:string|null=null)=>res.write('data: '+JSON.stringify({id,object:'chat.completion.chunk',created,model:requestedModel,choices:[{index:0,delta,finish_reason}]})+'\n\n')
            emit({role:'assistant',content:''})
            if(toolCall){
                emit({tool_calls:[{index:0,...toolCall}]});emit({},'tool_calls');res.end('data: [DONE]\n\n');return
            }
            // Keep the real local SSE stream open for media queue regression:
            // a committed queued user bubble must render before the reply settles.
            if(trimmedPrompt.startsWith('E2E MEDIA QUEUE HOLD'))await delay(4500)
            if(res.destroyed)return
            // Emit through the real SSE provider parser, not a synthetic API reply.
            for(const part of content.match(/.{1,32}|\n/gs)??[]){if(res.destroyed)return;emit({content:part});await delay(15)}
            emit({},'stop');res.end('data: [DONE]\n\n')
        } catch { if(!res.headersSent)json(res,{error:'Invalid E2E model request'},400);else res.end() }
    })
    const port=await listen(server)
    return {baseUrl:'http://127.0.0.1:'+port+'/v1',get count(){return requests},get contexts(){return contexts.slice()},get calls(){return calls.slice()},close:()=>closeServer(server)}
}

function requiredDir(name:string,marker:string):string {
    const path=process.env[name]
    if(!path||!isAbsolute(path)||!existsSync(join(path,marker)))throw Error('E2E '+name+' is missing or not prepared; run global setup')
    return resolve(path)
}
function copyFixtureAssets(codeDir:string,dataDir:string,hubDir:string,webDir:string,root:string,feedResearchFixture=false,headerActionsFixture=false,interactionFixture=false,sessionPromptFixture=false){
    cpSync(webDir,join(root,'web'),{recursive:true,errorOnExist:true,force:false})
    const extDir=join(dataDir,'extensions');mkdirSync(extDir,{recursive:true})
    for(const id of [...extensions,...(feedResearchFixture?['feed']:[]),...(headerActionsFixture?['notify','voice-call']:[]),...(interactionFixture?['permission-gate','question','questionnaire','mcp-elicitation']:[]),...(sessionPromptFixture?['session-prompt']:[])]){
        const source=feedResearchFixture&&(id==='web-search'||id==='web-fetch')?join(requiredDir('SEED_E2E_FEED_TOOLS_DIR','web-search/package.json'),id):join(requiredDir('SEED_E2E_EXTENSION_DIR','project-runtime/package.json'),id)
        if(!existsSync(join(source,'package.json'))||!(id==='mcp-elicitation'?existsSync(join(source,'ui','elicitation.mjs')):existsSync(join(source,'index.cjs'))))throw Error('Missing built E2E extension: '+id)
        const dest=join(extDir,id)
        cpSync(source,dest,{recursive:true,errorOnExist:true,force:false})
        if (id==='scheduler'||id==='familiar'||id==='mcp-elicitation') {
            const {version}=JSON.parse(readFileSync(join(dest,'package.json'),'utf8'))
            writeFileSync(join(dest,'.seedagent-install.json'),JSON.stringify({format:1,id,version,source:'official'}))
        }
    }
    // Use the pinned, installed official binary, never an installer or user vendor directory.
    const platform=process.platform==='win32'?'windows':process.platform
    if(['windows','linux','darwin'].includes(platform)&&['x64','arm64'].includes(process.arch)){
        const file=platform==='windows'?'pi-env.exe':'pi-env'
        const pinned=JSON.parse(readFileSync(join(hubDir,'package.json'),'utf8')).devDependencies?.['@earendil-works/pi-env']
        const pkg=join(hubDir,'node_modules','@earendil-works','pi-env')
        const version=JSON.parse(readFileSync(join(pkg,'package.json'),'utf8')).version
        if(typeof pinned!=='string'||version!==pinned)throw Error('E2E terminal vendor version must match pinned project-runtime')
        const from=join(pkg,'bin','pi-env-'+platform+'-'+process.arch,file)
        const dir=join(dataDir,'vendor','project-runtime',version);mkdirSync(dir,{recursive:true})
        cpSync(from,join(dir,file));if(platform!=='windows')chmodSync(join(dir,file),0o700)
    }
}
function writeWorkspace(workspace:string){
    mkdirSync(join(workspace,'docs','nested'),{recursive:true})
    writeFileSync(join(workspace,'README.md'),'# E2E workspace\n\n[Workspace guide](docs/guide.md)\n\nFixture README.\n')
    writeFileSync(join(workspace,'docs','guide.md'),'# Workspace guide\n\nA real local document.\n\n[Nested note](nested/note.md)\n\n![Fixture image](tiny.png)\n')
    writeFileSync(join(workspace,'docs','nested','note.md'),'# Nested note\n\nUnique nested fixture.\n')
    writeFileSync(join(workspace,'placeholder.txt'),'E2E fixture placeholder\n')
    writeFileSync(join(workspace,'docs','tiny.png'),Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2ioAAAAASUVORK5CYII=','base64'))
}
function within(root:string,path:string){const r=relative(root,path);return !!r&&!isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+sep)}

export interface E2EStack {
    baseUrl:string
    modelBaseUrl:string
    ownerToken:string
    backupToken:string
    dataDir:string
    workspaceDir:string
    agentId:string
    modelRequests:number
    feedPublishedDay:string
    modelContexts:string[]
    modelCalls:E2EModelCall[]
    request(path:string,method?:string,body?:unknown):Promise<Response>
    allowPreviewServer(server:ReturnType<typeof createServer>):void
    guardContext(context:BrowserContext):Promise<void>
    open(page:Page,path?:string):Promise<void>
    restart():Promise<void>
    close():Promise<void>
}

export interface E2EStackOptions {
    subagentStallPollMs?:number
    feedResearchFixture?:boolean
    headerActionsFixture?:boolean
    interactionFixture?:boolean
    sessionPromptFixture?:boolean
}

export async function startStack(options:E2EStackOptions={}):Promise<E2EStack>{
    const agentDir=requiredDir('SEED_E2E_AGENT_DIR','src/index.ts'),hubDir=requiredDir('SEED_E2E_HUB_DIR','src/extensions/project-runtime/package.json'),webDir=requiredDir('SEED_E2E_WEB_DIR','index.html')
    const requestedRoot=process.env.SEED_E2E_RUN_ROOT
    if(!requestedRoot||!isAbsolute(requestedRoot))throw Error('E2E run root must be prepared by global setup')
    const runRoot=realpathSync(requestedRoot),runStat=lstatSync(requestedRoot)
    if(runStat.isSymbolicLink()||!runStat.isDirectory()||dirname(runRoot)!==realpathSync(tmpdir())||!basename(runRoot).startsWith('seedcode-e2e-run-'))
        throw Error('Unexpected E2E run root')
    const root=mkdtempSync(join(runRoot,'seedcode-e2e-')),dataDir=join(root,'data'),workspaceDir=join(root,'workspace'),codeDir=join(root,'code'),home=join(root,'home'),temp=join(root,'temp'),keys=join(root,'keys')
    for(const dir of [dataDir,workspaceDir,codeDir,home,temp,keys])mkdirSync(dir)
    const localAppData=join(home,'AppData','Local'),appData=join(home,'AppData','Roaming')
    mkdirSync(localAppData,{recursive:true});mkdirSync(appData,{recursive:true})
    const ownerToken=token(),backupToken=token()
    // One recent original publication day, stable for this isolated stack and across restarts.
    const feedPublishedDay=new Date(Date.now()-86_400_000).toISOString().slice(0,10)
    let provider:Awaited<ReturnType<typeof modelProvider>>|undefined
    let child:ChildProcess|undefined,closing=false,launches=0,launchError='',logs=''
    const execPath=process.execPath,entry=pathToFileURL(join(agentDir,'src','index.ts')).href
    const loader=pathToFileURL(join(agentDir,'node_modules','tsx','dist','loader.mjs')).href
    let baseUrl=''
    const guardedContexts=new WeakSet<BrowserContext>()
    const previewOrigins=new Set<string>()
    function allowPreviewServer(server:ReturnType<typeof createServer>){
        const address=server.address()
        if(!server.listening||!address||typeof address==="string"||address.address!=="127.0.0.1")throw Error("E2E preview must be an owned loopback listener")
        const origin='http://127.0.0.1:'+address.port
        if(origin===baseUrl)throw Error("E2E preview must use a separate fixture listener")
        previewOrigins.add(origin);server.once('close',()=>previewOrigins.delete(origin))
    }
    async function guardContext(context:BrowserContext){
        if(guardedContexts.has(context))return
        guardedContexts.add(context)
        await context.route('**/*',async route=>{
            if(new URL(route.request().url()).origin===baseUrl||previewOrigins.has(new URL(route.request().url()).origin))await route.continue()
            else await route.abort('blockedbyclient')
        })
        await context.routeWebSocket('**/*',ws=>{
            const url=new URL(ws.url())
            if(url.protocol==='ws:'&&url.host===new URL(baseUrl).host)ws.connectToServer()
            else ws.close({code:1008,reason:'E2E isolated origin only'})
        })
    }
    function request(path:string,method='GET',body?:unknown){
        if(!path.startsWith('/')||path.startsWith('//')||path.includes('\\'))throw Error('E2E API path must be local')
        return fetch(baseUrl+path,{method,redirect:'error',headers:{Authorization:'Bearer '+ownerToken,'X-Seed-Backup-Token':backupToken,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(120_000)})
    }
    function launch(port:number){
        if(closing)return
        if(++launches>8){launchError='E2E supervisor restart limit reached';return}
        // Intentionally whitelist only OS shell/runtime necessities. All writable
        // home/cache/temp paths are new, and no proxy, cloud token or user settings
        // are inherited. PI_OFFLINE also avoids remote catalog/tool installation.
        const env:NodeJS.ProcessEnv={
            Path:process.env.Path??process.env.PATH,PATH:process.env.PATH??process.env.Path,
            SystemRoot:process.env.SystemRoot,ComSpec:process.env.ComSpec,PATHEXT:process.env.PATHEXT,WINDIR:process.env.WINDIR,
            LANG:'C.UTF-8',TERM:'xterm-256color',HOME:home,USERPROFILE:home,LOCALAPPDATA:localAppData,APPDATA:appData,XDG_CONFIG_HOME:home,XDG_CACHE_HOME:home,XDG_DATA_HOME:home,
            TMP:temp,TEMP:temp,TMPDIR:temp,DATA_DIR:dataDir,SEEDAGENT_CODE_ROOT:codeDir,SEEDAGENT_CREDENTIAL_KEY_FILE:join(keys,'master.key'),
            TSX_TSCONFIG_PATH:join(agentDir,'tsconfig.json'),BEARER_TOKEN:ownerToken,SEEDAGENT_LOCAL_BACKUP_TOKEN:backupToken,
            PORT:String(port),HOST:'127.0.0.1',PI_OFFLINE:'1',NODE_ENV:'production',SEEDAGENT_RESTART_MODE:'supervised',
            ...(options.subagentStallPollMs===undefined?{}:{SUBAGENT_STALL_POLL_MS:String(options.subagentStallPollMs)}),
        }
        // Windows treats PATH names case-insensitively; include only one.
        if(process.platform==='win32')delete env.PATH
        else delete env.Path
        // Source entry binds without a hostname today. Restrict only the
        // reserved E2E listening port to actual loopback, not product code.
        const bootstrap='import {Server} from "node:net";const original=Server.prototype.listen;const port='+port+';'+
            'Server.prototype.listen=function(...args){if(args[0]===port){if(typeof args[1]==="function")args.splice(1,0,"127.0.0.1");else args[1]="127.0.0.1";}else if(args[0]?.port===port)args[0]={...args[0],host:"127.0.0.1"};'+
            'if(args[0]===port||args[0]?.port===port)this.once("listening",()=>{if(this.address()?.address!=="127.0.0.1")process.exit(97)});return original.apply(this,args)};'+
            // The host re-reads the exact article and image bytes from the isolated fixture, never the internet.
            (options.feedResearchFixture===true?(()=>{
                const folder=join(requiredDir('SEED_E2E_FEED_SRC','web-fetch/article.html'),'web-fetch')
                const rss=join(dataDir,"feed-source-fixture.xml")
                writeFileSync(rss,`<rss version="2.0"><channel><title>E2E Feed</title><item><title>Fixture source preview</title><link>https://example.com/e2e-feed-article</link><description>Current fixture item.</description><pubDate>${new Date().toUTCString()}</pubDate></item></channel></rss>`)
                const article=(name:string)=>{
                    const target=join(dataDir,'feed-fixture-'+name)
                    const template=readFileSync(join(folder,name),'utf8')
                    if(!template.includes('{{FEED_PUBLISHED_DAY}}'))throw Error('Missing Feed fixture publication day')
                    writeFileSync(target,template.replaceAll('{{FEED_PUBLISHED_DAY}}',feedPublishedDay))
                    return target
                }
                const ranking=join(dataDir,'feed-chart.html')
                writeFileSync(ranking,'<main><article><a href="/game-tools">Pixel Tools</a> 123 stars today</article><article>Other row</article></main>')
                const originals={
                    'https://example.com/e2e-chart':[ranking,'text/html'],
                    "https://example.com/e2e-feed-source.xml":[rss,"application/rss+xml"],
                    'https://example.com/e2e-feed-article':[article('article.html'),'text/html'],
                    'https://example.com/e2e-feed-illustrated':[article('illustrated.html'),'text/html'],
                    'https://example.com/e2e-feed-raster.png':[join(folder,'raster.png'),'image/png'],
                    'https://example.com/e2e-feed-raster-2.png':[join(folder,'raster.png'),'image/png'],
                }
                const fixture=pathToFileURL(join(requiredDir('SEED_E2E_FEED_SRC','public-network.mjs'),'public-network.mjs')).href
                return 'const {installFeedPublicNetwork}=await import('+JSON.stringify(fixture)+');installFeedPublicNetwork('+JSON.stringify(originals)+','+JSON.stringify(join(dataDir,'feed-network-fixture.jsonl'))+');'
            })():'')+
            'process.on("message",m=>{if(m==="shutdown")process.emit("SIGTERM")});await import('+JSON.stringify(entry)+')'
        const current=spawn(execPath,['--import',loader,'--input-type=module','--eval',bootstrap],{
            cwd:root,env,windowsHide:true,stdio:['ignore','pipe','pipe','ipc'],
        })
        child=current
        const append=(chunk:Buffer)=>{logs=(logs+chunk.toString()).slice(-12000)}
        current.stdout?.on('data',append);current.stderr?.on('data',append)
        current.once('error',e=>{launchError='E2E host spawn failed: '+e.message})
        current.once('exit',(code,signal)=>{
            if(child!==current||closing)return
            if(code===0&&!signal)launch(port)
            else launchError='E2E host exited unexpectedly ('+String(code??signal)+')'
        })
    }
    async function ready(previousPid?:number){
        const deadline=Date.now()+35_000
        while(Date.now()<deadline){
            if(launchError)throw Error(launchError+'\n'+logs)
            if(child?.pid&&child.pid!==previousPid&&child.exitCode===null){
                try {
                    const health=await fetch(baseUrl+'/api/health',{signal:AbortSignal.timeout(800)})
                    if(health.ok){
                        const auth=await request('/api/auth/session')
                        if(auth.ok&&(await auth.json()).payload?.kind==='owner'){
                            const status=await request('/api/credential-protection/status')
                            if(status.ok&&!(await status.json()).payload?.busy)return
                        }
                    }
                }catch{}
            }
            await delay(100)
        }
        throw Error('E2E host failed readiness\n'+logs)
    }
    async function shutdown(current:ChildProcess){
        if(!current.pid||current.exitCode!==null||current.signalCode!==null)return
        const exited=once(current,'exit')
        if(current.connected)current.send('shutdown',()=>{})
        else current.kill()
        const kill=setTimeout(()=>current.kill(),12_000)
        try{await exited}finally{clearTimeout(kill)}
    }
    async function close(){
        if(closing)return;closing=true
        try{if(child)await shutdown(child)}finally{
            await provider?.close()
            // This is the exact root created by this fixture, not user data.
            if(!within(runRoot,root)||!root.includes('seedcode-e2e-'))throw Error('Unexpected E2E fixture root')
            rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100})
        }
    }
    async function expectOk(path:string,body:unknown){
        const response=await request(path,'POST',body)
        if(!response.ok)throw Error('E2E fixture setup failed at '+path+': '+response.status+' '+await response.text())
        return (await response.json()).payload
    }
    try{
        copyFixtureAssets(codeDir,dataDir,hubDir,webDir,root,options.feedResearchFixture===true,options.headerActionsFixture===true,options.interactionFixture===true,options.sessionPromptFixture===true)
        writeWorkspace(workspaceDir)
        provider=await modelProvider(options.feedResearchFixture===true,options.interactionFixture===true,feedPublishedDay)
        const reservation=createServer(),port=await listen(reservation)
        await closeServer(reservation)
        baseUrl='http://127.0.0.1:'+port;launch(port);await ready()
        await expectOk('/api/models/providers',{id:providerId,name:'E2E Provider',baseUrl:provider.baseUrl,api:'openai-completions',authMode:'apiKey',apiKey:'synthetic-e2e-model-key'})
        await expectOk('/api/models/providers/'+providerId+'/models',{id:modelId,name:'E2E Model',reasoning:false,input:['text'],contextWindow:32768,maxTokens:4096,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}})
        await expectOk('/api/models/providers/'+providerId+'/models',{id:workerModelId,name:'E2E Worker Model',reasoning:false,input:['text'],contextWindow:32768,maxTokens:4096,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}})
        await expectOk('/api/agents',{id:agentId,name:'E2E Agent',workspaceDir,defaultProvider:providerId,defaultModel:modelId,defaultThinkingLevel:'off'})
        if(options.interactionFixture){
            const fixture=join(workspaceDir,'interaction-mcp.mjs')
            cpSync(new URL('./interaction-mcp.mjs',import.meta.url),fixture)
            await expectOk('/api/mcp/servers',{id:'e2einteraction',enabled:true,agents:[agentId],description:'Synthetic interaction fixture',transport:{type:'stdio',command:process.execPath,args:[fixture]}})
            await expectOk('/api/mcp/servers/e2einteraction/connect',{})
        }
        return {
            baseUrl,modelBaseUrl:provider.baseUrl,ownerToken,backupToken,dataDir,workspaceDir,agentId,feedPublishedDay,request,guardContext,allowPreviewServer,get modelRequests(){return provider!.count},get modelContexts(){return provider!.contexts},get modelCalls(){return provider!.calls},
            async open(page,path='/'){
                if(!path.startsWith('/')||path.startsWith('//'))throw Error('E2E page path must be local')
                await guardContext(page.context())
                await page.addInitScript(({origin,ownerToken,agentId})=>{
                    if(location.origin!==origin||localStorage.getItem('openclaw_config'))return
                    const profile={id:'e2e-gateway',type:'remote',name:'E2E Server',apiBaseUrl:origin,token:ownerToken,lastNewSessionAgentId:agentId}
                    localStorage.setItem('openclaw_config',JSON.stringify({gateways:[profile],activeGatewayId:profile.id,apiBaseUrl:origin,token:ownerToken,language:'en'}))
                },{origin:baseUrl,ownerToken,agentId})
                await page.goto(baseUrl+path)
            },
            async restart(){const previous=child?.pid;if(child)await shutdown(child);await ready(previous)},
            close,
        }
    } catch(error){await close();throw error}
}
