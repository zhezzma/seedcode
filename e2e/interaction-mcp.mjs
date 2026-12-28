/** Isolated test-only MCP stdio transport. It accepts no commands and performs no external I/O. */
import { createInterface } from 'node:readline';
const input=createInterface({input:process.stdin,terminal:false});
const pending=new Map();
let sequence=0;
function send(message){ process.stdout.write(JSON.stringify({jsonrpc:'2.0',...message})+'\n'); }
function result(id,value){send({id,result:value});}
input.on('line',line=>{
    let m;
    try{m=JSON.parse(line);}catch{return;}
    if (!m.method && pending.has(m.id)){
        const id=pending.get(m.id);
        pending.delete(m.id);
        result(id,{content:[{type:'text',text:'MCP fixture action '+JSON.stringify(m.result??m.error)}]});
        return;
    }
    if(m.id===undefined)return;
    if(m.method==='initialize')result(m.id,{protocolVersion:m.params.protocolVersion,serverInfo:{name:'E2E Interaction',version:'1.0.0'},capabilities:{tools:{}}});
    else if(m.method==='tools/list')result(m.id,{tools:[{name:'collect',description:'Collect a harmless synthetic fixture answer via elicitation',inputSchema:{type:'object',properties:{mode:{type:'string'}},required:['mode'],additionalProperties:false}}]});
    else if(m.method==='tools/call' && m.params?.name==='collect'){
        const requestId='server-fixture-'+(++sequence);
        pending.set(requestId,m.id);
        send({id:requestId,method:'elicitation/create',params:{message:'MCP fixture asks for a color '+m.params.arguments.mode,requestedSchema:{type:'object',properties:{color:{type:'string',title:'Fixture color',minLength:1}},required:['color']}}});
    }else if(m.method==='ping')result(m.id,{});
    else send({id:m.id,error:{code:-32601,message:'Method not found'}});
});