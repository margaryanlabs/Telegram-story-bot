// Cross-invocation owner write reservation on the existing Neon lease table.
// Business permission writes and publishing are intentionally serialized.
export async function claimStoryLease(owner,token){
 if(String(process.env.VETO_STORAGE_PROVIDER||'').toLowerCase()!=='neon')return true;
 const {neonStoreOperation}=await import('./neon-store.js');
 return (await neonStoreOperation('claim_business_write_lease',{userId:String(owner),leaseToken:token,ttlSeconds:340})).acquired===true;
}
export async function releaseStoryLease(owner,token){
 if(String(process.env.VETO_STORAGE_PROVIDER||'').toLowerCase()!=='neon')return;
 const {neonStoreOperation}=await import('./neon-store.js');
 await neonStoreOperation('release_business_write_lease',{userId:String(owner),leaseToken:token});
}
