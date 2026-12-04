import { createContext, useContext, type ReactNode } from "react";

export const SafeAreaInsetsContext = createContext({ top: 0, right: 0, bottom: 0, left: 0 });

export const useSafeAreaInsets = () => useContext(SafeAreaInsetsContext);

export function SafeAreaProvider({ children }: { children: ReactNode }) {
  return children;
}
