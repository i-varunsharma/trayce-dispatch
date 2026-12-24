import {isIP} from 'node:net';

export function listenOptions(env) {
  const railway=env.RAILWAY_ENVIRONMENT_ID || env.RAILWAY_SERVICE_ID || env.RAILWAY_PROJECT_ID;
  const host=env.HOST??(railway?'0.0.0.0':'127.0.0.1');
  if(!isIP(host) && !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(host))
    throw Error('Invalid HOST');
  const port=env.PORT??'3000';
  if(!/^\d+$/.test(port) || Number(port)>65535) throw Error('Invalid PORT');
  return {host,port:Number(port)};
}
