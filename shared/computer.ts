export interface ComputerDevice {
  id: string;
  name: string;
  platform: string;
  folder: string;
  online: boolean;
  version?: string;
  preparing?: boolean;
  lastSeenAt: string;
}

export type ComputerModel = { id: string; name: string; model: string };
export type ComputerModels = { modelIds: string[]; defaultModelId: string };
export type ComputerStatus = "awaiting_approval" | "queued" | "running" | "stopping" | "completed" | "failed" | "cancelled" | "declined";
export interface ComputerSummary {
  id: string;
  previousTaskId?: string;
  title: string;
  modelId: string;
  modelName: string;
  deviceId: string;
  deviceName: string;
  folder: string;
  createdAt: string;
  updatedAt: string;
  status: ComputerStatus;
  canContinue: boolean;
}
export interface ComputerEvent {
  kind: "status" | "message" | "delta" | "command" | "file" | "error";
  text: string;
  at: string;
}
export interface ComputerTask extends ComputerSummary {
  instruction: string;
  events: ComputerEvent[];
}
export interface ComputerInstaller {
  platform: "win32" | "darwin";
  arch: "x64" | "arm64";
  version: string;
  url: string;
  filename: string;
  bytes: number;
  sha256: string;
}
export interface ComputerOverview {
  installers: ComputerInstaller[];
  devices: ComputerDevice[];
  models: ComputerModel[];
  defaultModelId: string;
  tasks: ComputerSummary[];
  enrollmentEnabled: boolean;
}
