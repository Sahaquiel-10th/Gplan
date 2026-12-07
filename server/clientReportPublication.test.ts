import test from 'node:test';
import assert from 'node:assert/strict';
import { publicationVersion,shanghaiDate,yesterdayShanghai,ensurePublishedReport,ReportNotAvailable } from './clientReportPublication.js';
import type { Pool,RowDataPacket } from 'mysql2/promise';
test('北京时间跨日与昨日不受主机时区影响',()=>{
  const now=new Date('2026-10-15T19:00:00Z');
  assert.equal(shanghaiDate(now),'2026-10-16');
  assert.equal(yesterdayShanghai(now),'2026-10-15');
});
test('交易游标推进后批次失效，库存采样修正也会失效',()=>{
  const a=[{resource_name:'sale_outbound',modified_through:'2026-10-15T19:00:00Z'}] as RowDataPacket[];
  const b=[{resource_name:'sale_outbound',modified_through:'2026-10-16T19:00:00Z'}] as RowDataPacket[];
  assert.equal(publicationVersion(a),publicationVersion(a));
  assert.notEqual(publicationVersion(a),publicationVersion(b));
  assert.notEqual(publicationVersion(a,'old'),publicationVersion(a,'corrected'));
  assert.notEqual(publicationVersion(a),publicationVersion([...a,{resource_name:'transfer_in',modified_through:'2026-11-19T03:00:00Z'}] as RowDataPacket[]));
  assert.equal(publicationVersion([{resource_name:'inventory',modified_through:'yesterday'}] as RowDataPacket[],'frozen'),publicationVersion([{resource_name:'inventory',modified_through:'today'}] as RowDataPacket[],'frozen'));
});
test('错误客户端和未来日期不能生成数据',async()=>{
  const db={} as Pool;
  await assert.rejects(ensurePublishedReport(db,'company_default','unrelated','2026-10-13'),ReportNotAvailable);
  await assert.rejects(ensurePublishedReport(db,'company_default','winona_daily_trial','2999-01-01'),ReportNotAvailable);
});

test('零点后采样仍归前一业务日，并保留真实库存观察时点',async()=>{
 const {captureInventorySnapshot}=await import('./inventorySnapshots.js');
 const calls:Array<{sql:string;args:any[]}> = [];
 const db={execute:async(sql:string,args:any[])=>{calls.push({sql,args});if(sql.startsWith('SELECT'))return[[{storage_code:'CK001',source_sku_code:'sku',source_spec_uid:'spec',product_spec_uid:'spec',product_code:'6958717860100',product_name:'产品',quantity:123}]];return[{}];}} as unknown as Pool;
 await captureInventorySnapshot(db,'company_default','2026-12-07T16:05:00.000Z');
 const write=calls.find(c=>c.sql.startsWith('INSERT IGNORE'))!;assert(write);assert.equal(write.args[1],'2026-12-07');
 const points=JSON.parse(write.args[2]);assert.equal(points[0].inventory_date,'2026-12-08');assert.equal(points[0].snapshot_time,'2026-12-08T00:05:00.000+08:00');assert.equal(points[0].quantity,123);
 assert(!calls.some(c=>/UPDATE|DELETE/.test(c.sql)),'定时采样不得改写已有历史快照');
});
