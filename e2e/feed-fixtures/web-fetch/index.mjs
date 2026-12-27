import {defineExtension,defineTool} from "@earendil-works/pi-durable";
import {Type} from "typebox";

const urls=new Set(["https://example.com/e2e-feed-article","https://example.com/e2e-feed-illustrated"]);
const text="Synthetic raster fixture: the example compares two measured passes and reports the same output.";
export const activate=()=>({extension:defineExtension({name:"web-fetch",tools:[defineTool({
    name:"web_fetch",description:"Isolated deterministic research fixture",parameters:Type.Object({url:Type.String(),maxLength:Type.Optional(Type.Number())}),
    async execute(args){
        const {url}=args;
        if(!urls.has(url))throw Error("Unexpected fixture target");
        return {output:[{type:"text",text:`URL: ${url}\n\n---\n\n${text}`}],details:{url,finalUrl:url,title:"Fixture",status:200,contentType:"text/plain"}};
    },
})]})});
