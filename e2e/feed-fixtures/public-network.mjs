// E2E-only network fixture installed inside the disposable child host before imports.
// The actual Feed HTTPS reader runs normally over the system network stack fetch.
// This fixture serves the fixture URLs through a fetch hook and rejects actual
// outbound non-loopback TCP connections in the test child.
import { readFile } from 'node:fs/promises'
import { appendFileSync } from 'node:fs'
import dns from 'node:dns/promises'
import net from 'node:net'

export function installFeedPublicNetwork(originals, diagnosticsPath) {
    const record = value => { if(diagnosticsPath) appendFileSync(diagnosticsPath,JSON.stringify(value)+'\n') }
    const files = new Map(Object.entries(originals))
    const address = {address:'93.184.216.34',family:4}
    // All genuine E2E infrastructure uses the numeric loopback model/server.
    // Keep the fixture-only synthetic HTTPS response separate from real sockets.
    const connect=net.Socket.prototype.connect
    net.Socket.prototype.connect=function(...args){
        const [target,host]=Array.isArray(args[0])?args[0]:args
        const address=target&&typeof target==='object'&&!target.path?target.host:
            typeof target==='number'&&typeof host==='string'?host:undefined
        if(address!=='127.0.0.1'&&address!=='::1'){
            record({kind:'unexpected-socket'});throw new Error('Unexpected outbound socket in isolated Feed E2E')
        }
        return connect.apply(this,args)
    }
    const originalLookup = dns.lookup
    dns.lookup = async function(host, options) {
        if (host==='example.com') return options?.all ? [address] : address
        // Ordinary local stack infrastructure may resolve the local model endpoint only.
        if (host==='localhost') return originalLookup.call(this,host,options)
        throw new Error('Unexpected DNS lookup in isolated Feed E2E')
    }
    const originalFetch = globalThis.fetch
    globalThis.fetch = async function(input, init) {
        const url = typeof input==='string' ? input : input instanceof URL ? input.href : input?.url
        const entry = files.get(url)
        if (!entry) return originalFetch.call(this, input, init)
        record({kind:'fixture-fetch',url})
        if (init?.signal?.aborted) throw init.signal.reason
        const bytes = await readFile(entry[0])
        return new Response(bytes,{status:200,headers:{'content-type':entry[1],'content-length':String(bytes.length)}})
    }
}