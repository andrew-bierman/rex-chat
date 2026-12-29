import type { ConnectionState } from "./ChatHeader";

export interface ReconnectBannerModel {
  visible: boolean;
  offline: boolean;
  title: string;
  detail: string;
}

export function deriveReconnectBanner(params: {
  connectionState: ConnectionState;
  isOnline: boolean;
  isMock: boolean;
  notice?: string;
}): ReconnectBannerModel {
  const { connectionState, isOnline, isMock, notice } = params;
  if (isMock) {
    return {
      visible: false,
      offline: false,
      title: "",
      detail: "",
    };
  }

  if (!isOnline) {
    return {
      visible: true,
      offline: true,
      title: "Offline",
      detail: "Network connection unavailable. Waiting to reconnect…",
    };
  }

  if (connectionState === "reconnecting") {
    const trimmed = notice?.trim() ?? "";
    return {
      visible: true,
      offline: false,
      title: "Reconnecting to live stream",
      detail: trimmed || "Connection interrupted. Retrying automatically…",
    };
  }

  return {
    visible: false,
    offline: false,
    title: "",
    detail: "",
  };
}
