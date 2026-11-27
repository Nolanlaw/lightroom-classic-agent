// Execute a local server from its pinned JSON specification using the installed MCP SDK.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { Client } from '../runtime/photoshop/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '../runtime/photoshop/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';

function parseArgs(argv) {
  const positionals=[];
  let timeoutOverride;
  for (let index=0; index<argv.length; index++) {
    const arg=argv[index];
    if (arg==='--timeout-ms') {
      if (timeoutOverride!==undefined || index+1===argv.length) throw new Error('Supply one --timeout-ms value');
      timeoutOverride=argv[++index];
    } else {
      positionals.push(arg);
    }
  }
  const [specPath, output, ...calls]=positionals;
  if (!specPath || !output) throw new Error('Missing server specification or result file');
  const rawTimeout=timeoutOverride ?? process.env.CREATIVE_MCP_TOOL_TIMEOUT_MS ?? '360000';
  const timeout=Number(rawTimeout);
  if (!/^\d+$/.test(rawTimeout) || timeout<1 || timeout>2147483647) {
    throw new Error('Tool timeout must be a positive integer within the Node timer range');
  }
  return {specPath, output, calls, timeout};
}

let args;
try {
  args=parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  console.error('Usage: node creative-mcp.mjs [--timeout-ms <ms>] SERVER.json RESULT.json ["tool",{"param":"value"}] ...');
  process.exit(2);
}
const {specPath,output,calls,timeout}=args;
const spec=JSON.parse((await readFile(specPath,'utf8')).replace(/^\ufeff/,''));
const transport=new StdioClientTransport({command:spec.command,args:spec.args,cwd:spec.cwd,
  env:{...process.env,...spec.env},stderr:'pipe'});
const client=new Client({name:'creative-agent-local-client',version:'1.0.0'});
const report={server:null,tools:[],calls:[]};
await mkdir(dirname(resolve(output)),{recursive:true});
const logs=[];
transport.stderr?.on('data',chunk=>logs.push(chunk.toString()));
try {
  await client.connect(transport,{timeout:20000});
  report.server=client.getServerVersion();
  report.tools=(await client.listTools()).tools.map(x=>({name:x.name,input:x.inputSchema}));
  for(const raw of calls){
    const [name,args]=JSON.parse(raw);
    const result=await client.callTool({name,arguments:args},undefined,{timeout});
    const summary=[];
    for(const item of result.content ?? []) {
      if(item.type==='image'){
        const path=resolve(dirname(output),name+'-'+report.calls.length+'-'+summary.length+(item.mimeType==='image/png'?'.png':'.jpg'));
        await writeFile(path,Buffer.from(item.data,'base64'));
        summary.push({type:'image',path});
      } else summary.push(item);
    }
    report.calls.push({name,isError:Boolean(result.isError),content:summary,structuredContent:result.structuredContent});
    if(result.isError){process.exitCode=1;break;}
  }
} catch(error){
  report.error=String(error);
  process.exitCode=1;
} finally {
  await client.close();
  await writeFile(output,JSON.stringify(report,null,2),'utf8');
  if(logs.length) await writeFile(output+'.stderr.log',logs.join(''),'utf8');
}
console.log(JSON.stringify({server:report.server,tools:report.tools.length,calls:report.calls,error:report.error}));
