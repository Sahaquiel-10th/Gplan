import test from 'node:test';
import assert from 'node:assert/strict';
import { buildClientReport,reportDate,reportShops } from './clientDailyReport.js';
import type { Connection } from 'mysql2/promise';
function mockDb(sources:any[][],unresolved=0,approvedThrough='2026-11-19T03:00:00Z',approvedRows?:any[]):Connection{
 return {query:async(sql:string,params:any[])=>{
  if(sql.includes('FROM ods_wln_sale_outbound h'))return[sources[0]||[]];
  if(sql.includes('FROM ods_wln_purchase_inbound h'))return[sources[1]||[]];
  if(sql.includes('SELECT COUNT(*) unresolved_rows FROM ods_wln_stock_movements'))return[[{unresolved_rows:unresolved}]];
  if(sql.includes('FROM ods_wln_stock_movements m'))return[sources[2]||[]];
  if(sql.includes('SELECT resource_name,cursor_json'))return[sources[4]||[]];
  if(sql.includes('SELECT cursor_json'))return[[{cursor_json:{initialFrom:'2026-08-22T16:00:00Z',modifiedThrough:approvedThrough}}]];
  if(sql.includes('SELECT COUNT(*) unresolved_rows'))return[[{unresolved_rows:0}]];
  if(sql.includes('FROM ods_wln_approved_stock_stream m'))return[approvedRows??[
   ...(sources[2]||[]).filter(r=>r.resource!=='sales_return').map(r=>({...r,bill_type_name:r.resource==='transfer_out'?'调拨出库':'调拨入库',quantity_delta:r.resource==='transfer_out'?-r.quantity:r.quantity,document_no:'D-test'}))
  ]];
  if(sql.includes('FROM ods_wln_client_after_sales'))return[[]];
  if(sql.includes('FROM data_client_scope_sync_progress'))return[[]];
  throw Error('Unexpected query '+sql);
 },execute:async(sql:string)=>{if(sql.includes('FROM data_inventory_report_snapshots'))return[sources[3]||[]];throw Error('Unexpected execute '+sql);}} as unknown as Connection;
}
test('拒绝无效自然日，避免跨日数据错位',()=>{
  assert.equal(reportDate('2026-10-14'),'2026-10-14');
  for(const value of ['2026-02-30','2026-13-01','2026-1-1','',undefined])assert.throws(()=>reportDate(value));
});
test('合并指定来源的出库并保留仓库库存与独立业务日期',async()=>{
  const sources=[
    [{shop_id:'3B9FA6FA29993AA2A18DDCA355FD787A',storage_code:'CK001',product_code:'6901234567892',product_name:'产品',quantity:2,movement_time:'2026-10-14T12:00:00+08:00'},
     {shop_id:'1D0EB38BF5003BE59100A3D6F069190A',storage_code:'CK001',product_code:'6901234567892',product_name:'产品',quantity:3,movement_time:'2026-10-14T13:00:00+08:00'}],
    [{storage_code:'CK001',inbound_type:'PURCHASE',product_code:null,product_name:'未提供条码商品',quantity:8,movement_time:'2026-10-14T00:00:00+08:00'},
    {storage_code:'CK001',inbound_type:'SALES_RETURN',product_code:null,product_name:'未提供条码商品',quantity:2,movement_time:'2026-10-14T12:00:00+08:00'}],
    [{resource:'transfer_out',storage_code:'CK001',product_code:'6901234567892',product_name:'产品',quantity:7,movement_time:'2026-10-14T14:00:00+08:00'},
     {resource:'transfer_in',storage_code:'CK008',product_code:'6901234567892',product_name:'产品',quantity:7,movement_time:'2026-10-14T14:00:00+08:00'},
     {resource:'sales_return',storage_code:'CK008',product_code:'6901234567892',product_name:'产品',quantity:1,movement_time:'2026-10-14T15:00:00+08:00'}],
    [{rows_json:[{storage_code:'CK001',source_spec_uid:'uid',product_code:'6901234567892',product_name:'产品',quantity:100,inventory_date:'2026-10-15',snapshot_time:'2026-10-15T03:00:00+08:00'}],quality_json:{status:'complete'},revision:'test'}],
    ['transfer_in','transfer_out','sales_return'].map(resource_name=>({resource_name,cursor_json:{initialFrom:'2026-08-22T16:00:00.000Z',modifiedThrough:'2026-11-19T03:00:00.000Z'}})),
    [{unresolved_rows:0}]
  ];
  const db=mockDb(sources);
  const result=await buildClientReport(db,'company_default','2026-10-14');
  const sale=result.rows.find(x=>x.record_type==='outbound'&&x.outbound_type==='SALES')!;
  assert.equal(sale.outbound_quantity,5);
  assert.equal(sale.movement_times.length,2);
  assert.equal(sale.inventory_quantity,null);
  assert.equal(sale.inbound_type,null);
  const receipts=result.rows.filter(x=>x.record_type==='inbound');
  assert.equal(receipts.length,4);
  const transfer=result.rows.find(x=>x.outbound_type==='TRANSFER')!;
  assert.equal(transfer.outbound_quantity,7);
  assert.equal(transfer.shop_name,null);
  assert.equal(receipts.find(x=>x.inbound_type==='TRANSFER')!.inbound_quantity,7);
  assert.equal(result.movementStatus.status,'complete');
  assert.equal(receipts.find(x=>x.inbound_type==='PURCHASE')!.inbound_quantity,8);
  assert.equal(receipts.filter(x=>x.inbound_type==='SALES_RETURN').reduce((sum,x)=>sum+x.inbound_quantity!,0),3);
  const inventory=result.rows.find(x=>x.record_type==='inventory')!;
  assert.equal(inventory.shop_name,null);
  assert.equal(inventory.inventory_date,'2026-10-15');
  assert.equal(inventory.business_date,'2026-10-14');
  assert.equal(result.missingBarcodes,2);
});
test('只归并指定三个来源，不纳入其他抖店',()=>{
  assert.equal(reportShops['3B9FA6FA29993AA2A18DDCA355FD787A'],'[微信视频号]小象优选家');
  assert.equal(reportShops['1D0EB38BF5003BE59100A3D6F069190A'],reportShops['9CE3621FFA5F355CB3CDEB82D0C98CDF']);
  assert.equal(reportShops['54B539EC22913949BB548C8A34A78D67'],undefined);
  assert.equal(Object.keys(reportShops).length,13);
});
test('未能确认商品身份的仓库记录不外泄，并明确标注数据缺口',async()=>{
 const sources=[[],[],[],[],['transfer_in','transfer_out','sales_return'].map(resource_name=>({resource_name,cursor_json:{initialFrom:'2026-08-22T16:00:00Z',modifiedThrough:'2026-11-19T03:00:00Z'}})),[{unresolved_rows:2}]];
 const db=mockDb([[],[],[],[],['transfer_in','transfer_out','sales_return'].map(resource_name=>({resource_name,cursor_json:{initialFrom:'2026-08-22T16:00:00Z',modifiedThrough:'2026-11-19T03:00:00Z'}}))],2);
 const result=await buildClientReport(db,'company_default','2026-11-18');
 assert.equal(result.rows.length,0);assert.equal(result.movementStatus.status,'partial');assert.equal(result.movementStatus.unresolved_rows,2);assert.match(result.movementStatus.message!,/无法确认品牌/);
});

const transferIncidentProduct={product_code:'6958717860100',product_name:'80g柔润保湿霜',movement_time:'2026-11-30T00:00:00+08:00'};
function transferIncidentSources(){return[
 [{...transferIncidentProduct,shop_id:'E193AF01F2CE3679BF5A61FAF67231F9',storage_code:'CK001',quantity:587}],[],
 [{...transferIncidentProduct,resource:'transfer_out',storage_code:'CK001',quantity:13000},
  {...transferIncidentProduct,resource:'transfer_in',storage_code:'CK008',quantity:13000},
  {...transferIncidentProduct,resource:'sales_return',storage_code:'CK001',quantity:86}],
 [{rows_json:[{...transferIncidentProduct,source_spec_uid:'spec',storage_code:'CK001',quantity:22757,inventory_date:'2026-12-01',snapshot_time:'2026-12-01T03:05:27+08:00'}],quality_json:{status:'complete'},revision:'frozen'}],
 ['transfer_in','transfer_out','sales_return'].map(resource_name=>({resource_name,cursor_json:{initialFrom:'2026-08-22T16:00:00Z',modifiedThrough:'2026-11-30T19:36:24Z'}}))
];}

test('凌晨旧流水只覆盖业务日早段时，保留已同步的13000调拨，不因切源变成只有587销售',async()=>{
 for(const partialRows of [[],[{...transferIncidentProduct,bill_type_name:'调拨出库',storage_code:'CK001',quantity_delta:-500,document_no:'early-partial'}]]){
  const result=await buildClientReport(mockDb(transferIncidentSources(),0,'2026-11-29T19:38:26Z',partialRows),'company_default','2026-11-30');
  const outgoing=result.rows.filter(r=>r.outbound_type==='TRANSFER');
  assert.equal(outgoing.length,1);assert.equal(outgoing[0].outbound_quantity,13000);
  assert.equal(result.rows.find(r=>r.inbound_type==='TRANSFER')!.inbound_quantity,13000);
  assert.equal(result.rows.find(r=>r.outbound_type==='SALES')!.outbound_quantity,587);
  assert.equal(result.rows.filter(r=>r.record_type==='outbound').reduce((sum,r)=>sum+r.outbound_quantity!,0),13587);
  assert.equal(result.rows.find(r=>r.record_type==='inventory')!.inventory_quantity,22757);
  assert.equal(result.movementStatus.status,'partial');
 }
});

test('次日完整流水发布后再切换调拨来源，13000只计一次并保持历史库存',async()=>{
 const result=await buildClientReport(mockDb(transferIncidentSources(),0,'2026-11-30T19:36:37Z'),'company_default','2026-11-30');
 const outgoing=result.rows.filter(r=>r.outbound_type==='TRANSFER');assert.equal(outgoing.length,1);assert.equal(outgoing[0].outbound_quantity,13000);
 assert.equal(result.rows.find(r=>r.inbound_type==='TRANSFER')!.inbound_quantity,13000);
 assert.equal(result.rows.find(r=>r.record_type==='inventory')!.inventory_quantity,22757);
 assert.equal(result.movementStatus.status,'complete');
});
