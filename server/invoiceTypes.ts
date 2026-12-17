export const invoiceLimits = { files: 500, uploadBytes: 100 * 1024 * 1024, totalBytes: 500 * 1024 * 1024, expandedBytes: 250 * 1024 * 1024, pagesPerFile: 100, pagesPerJob: 2000 };
export const invoiceExtensions = [".pdf", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff", ".heic", ".heif", ".avif", ".ofd", ".xml", ".txt", ".docx", ".xlsx", ".xls", ".csv", ".zip", ".rar", ".7z"];
export const invoiceHeaders = ["序号", "销货方", "开票日期", "发票号码", "未税金额（元）", "税额（元）", "价税合计（元）", "备注", "开票内容明细"];
export const maxInvoiceDetailsLength = 12000;
// Older jobs predate contentDetails. New rows store one printed item per line.
export type InvoiceRow = { id: string; seller: string; buyer: string; date: string; number: string; code: string; net: number | null; tax: number | null; total: number | null; currency: string; remark: string; contentDetails?: string; warnings: string[]; duplicateOf?: string };
export type InvoiceUnit = { id: string; page: number; text: string; imagePath?: string; status: "pending" | "processing" | "completed" | "failed" | "interrupted"; rows: InvoiceRow[]; error: string; attempts: number };
export type InvoiceItem = { id: string; attachmentId: string; filename: string; hash?: string; status: "pending" | "processing" | "completed" | "partial" | "failed" | "interrupted" | "duplicate" | "expanded"; error: string; units: InvoiceUnit[]; duplicateOf?: string };
export type InvoiceJob = { id: string; companyId: string; userId: string; agentId: string; requestKey: string; name: string; status: "queued" | "processing" | "completed" | "partial" | "failed"; sourceIds: string[]; items: InvoiceItem[]; revision: number; retryKeys: string[]; createdAt: string; updatedAt: string };
export type PublicInvoiceJob = Omit<InvoiceJob, "companyId" | "userId" | "requestKey" | "items"> & { items: (Omit<InvoiceItem, "units"> & { units: Omit<InvoiceUnit, "text" | "imagePath">[] })[] };
