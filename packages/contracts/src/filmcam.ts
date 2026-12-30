export const cameraActions = ['stock', 'list', 'cost', 'sell'] as const;
export type CameraAction = (typeof cameraActions)[number];
export const cameraLabels: Record<CameraAction, string> = {
  stock: '登记入库',
  list: '标为在售',
  cost: '追加费用',
  sell: '确认售出',
};
export type CameraStatus = {
  version: number;
  origin: string | null;
  stored: boolean;
  connected: boolean;
  actions: CameraAction[];
  available: CameraAction[] | null;
};
export type CameraReply = {
  text: string;
  choices?: { label: string; ticket: string }[];
};
