export interface WorkbenchChatPreferences {
  version: number;
  natural: boolean;
  qqBinding: string | null;
  peers: { key: string; label: string }[];
}
