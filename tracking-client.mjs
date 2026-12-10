/** Server only. Call from your durable outbox after the payment provider verifies the sale. */
import {createHmac} from 'node:crypto';

export async function sendNoctraEvent(event,{endpoint=process.env.NOCTRA_TRACKING_URL,secret=process.env.NOCTRA_TRACKING_SECRET,fetchImpl=fetch}={}){
  try{
    const url=new URL(endpoint);if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||!secret)return{ok:false,retryable:false,code:'configuration_required'};
    const body=JSON.stringify(event),timestamp=String(Math.floor(Date.now()/1000));
    const signature='sha256='+createHmac('sha256',secret).update(timestamp+'.'+body).digest('hex');
    const response=await fetchImpl(url,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json','X-Tracking-Timestamp':timestamp,'X-Tracking-Signature':signature},body,signal:AbortSignal.timeout(10000)});
    return{ok:response.ok,status:response.status,retryable:[408,425,429].includes(response.status)||response.status>=500};
  }catch{return{ok:false,retryable:true,code:'delivery_unavailable'};}
}

/** Verification for the generic receiver. Reject malformed signatures before comparing. */
export function verifyNoctraWebhook(rawBody,signature,secret){
  if(typeof signature!=='string'||!/^sha256=[a-f0-9]{64}$/.test(signature)||typeof rawBody!=='string')return false;
  const expected='sha256='+createHmac('sha256',secret).update(rawBody).digest('hex');
  // The caller must deduplicate the stable event_id in durable storage as well.
  return timingSafeEqualStrings(signature,expected);
}
function timingSafeEqualStrings(a,b){
  // Import is static and server-only; no browser credential ever enters this module.
  return timingSafeEqual(Buffer.from(a),Buffer.from(b));
}
import {timingSafeEqual} from 'node:crypto';
