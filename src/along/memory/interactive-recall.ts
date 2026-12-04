import type { MemoryBackend } from './model.ts'

export const INTERACTIVE_RECALL_WAIT_MS=900

/** The SDK serializes work. Leave one search warming up while other Worker queries use their own SQLite scope. */
export class InteractiveRecall {
  private active?:{key:string;result:Promise<string[]>}

  search(backend:MemoryBackend,input:Parameters<MemoryBackend['search']>[0]):Promise<string[]> {
    const key=JSON.stringify([input.userId,input.query,input.limit])
    if (this.active) return this.active.key===key?this.active.result:Promise.reject(new Error('memory search busy'))

    let timer:ReturnType<typeof setTimeout>
    const timeout=new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>reject(new Error('interactive memory search timed out')),INTERACTIVE_RECALL_WAIT_MS)
    })
    const work=Promise.resolve().then(()=>backend.search(input)).finally(()=>{
      clearTimeout(timer)
      this.active=undefined
    })
    const result=Promise.race([work,timeout])
    this.active={key,result}
    return result
  }
}
