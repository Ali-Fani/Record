import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

export type Theme = "light" | "dark";

export interface ThemeTransitionOrigin {
  x: number;
  y: number;
}

type ThemeToggleArg = ThemeTransitionOrigin | React.MouseEvent<HTMLElement>;

interface ThemeContextType {
  theme: Theme;
  toggleTheme?: (originOrEvent?: ThemeToggleArg) => void;
  switchable: boolean;
}

const ThemeContext = createContext<ThemeContextType | undefined>(undefined);

interface ThemeProviderProps {
  children: React.ReactNode;
  defaultTheme?: Theme;
  switchable?: boolean;
}

const THEME_STORAGE_KEY = "voicenote:theme";
const LIGHT_THEME_COLOR = "#fff8ed";
const DARK_THEME_COLOR = "#131622";
const TRANSITION_DURATION_MS = 680;

function applyThemeToDom(theme: Theme) {
  const root = document.documentElement;
  root.classList.toggle("dark", theme === "dark");
  const metaThemeColor = document.querySelector('meta[name="theme-color"]');
  if (metaThemeColor) {
    metaThemeColor.setAttribute("content", theme === "dark" ? DARK_THEME_COLOR : LIGHT_THEME_COLOR);
  }
}

export function ThemeProvider({
  children,
  defaultTheme = "light",
  switchable = false,
}: ThemeProviderProps) {
  const [theme, setTheme] = useState<Theme>(() => {
    if (switchable) {
      try {
        const stored = localStorage.getItem(THEME_STORAGE_KEY) || localStorage.getItem("theme");
        if (stored === "light" || stored === "dark") return stored;
      } catch {
        // Ignore storage access errors
      }
    }
    return defaultTheme;
  });

  const fallbackTimerRef = useRef<number | null>(null);

  useEffect(() => {
    applyThemeToDom(theme);
    if (switchable) {
      try {
        localStorage.setItem(THEME_STORAGE_KEY, theme);
      } catch {
        // Ignore storage access errors
      }
    }
  }, [theme, switchable]);

  useEffect(() => {
    return () => {
      if (fallbackTimerRef.current !== null) window.clearTimeout(fallbackTimerRef.current);
    };
  }, []);

  const toggleTheme = useCallback(
    (originOrEvent?: ThemeToggleArg) => {
      let origin: ThemeTransitionOrigin | undefined;
      if (originOrEvent) {
        if ("x" in originOrEvent && "y" in originOrEvent) {
          origin = originOrEvent;
        } else if ("currentTarget" in originOrEvent && originOrEvent.currentTarget) {
          const rect = originOrEvent.currentTarget.getBoundingClientRect();
          origin = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        }
      }

      const nextTheme: Theme = theme === "light" ? "dark" : "light";
      const toDark = nextTheme === "dark";
      const prefersReducedMotion =
        typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

      const docWithTransition = document as Document & {
        startViewTransition?: (callback: () => void) => { ready: Promise<void>; finished: Promise<void> };
      };

      const root = document.documentElement;
      const x = origin?.x ?? window.innerWidth / 2;
      const y = origin?.y ?? 32;
      const maxRadius = Math.hypot(
        Math.max(x, window.innerWidth - x),
        Math.max(y, window.innerHeight - y)
      );

      if (prefersReducedMotion || typeof docWithTransition.startViewTransition !== "function") {
        if (!prefersReducedMotion) {
          root.classList.add("theme-transitioning");
          if (fallbackTimerRef.current !== null) window.clearTimeout(fallbackTimerRef.current);
          fallbackTimerRef.current = window.setTimeout(() => {
            root.classList.remove("theme-transitioning");
            fallbackTimerRef.current = null;
          }, 480);
        }
        applyThemeToDom(nextTheme);
        setTheme(nextTheme);
        return;
      }

      // Direction attribute layers snapshots so Light->Dark expands the night sky outward
      // and Dark->Light retracts the night sky back into the toggle to reveal daylight beneath.
      root.dataset.themeTransition = toDark ? "to-dark" : "to-light";

      const transition = docWithTransition.startViewTransition(() => {
        applyThemeToDom(nextTheme);
        flushSync(() => {
          setTheme(nextTheme);
        });
      });

      void transition.ready
        .then(() => {
          const clipPath = toDark
            ? [`circle(0px at ${x}px ${y}px)`, `circle(${maxRadius}px at ${x}px ${y}px)`]
            : [`circle(${maxRadius}px at ${x}px ${y}px)`, `circle(0px at ${x}px ${y}px)`];

          const filter = toDark
            ? [
                "drop-shadow(0 0 26px rgba(167, 155, 255, 0.7))",
                "drop-shadow(0 0 34px rgba(84, 216, 182, 0.45))",
                "drop-shadow(0 0 0px rgba(84, 216, 182, 0))",
              ]
            : [
                "drop-shadow(0 0 0px rgba(255, 215, 106, 0))",
                "drop-shadow(0 0 34px rgba(255, 215, 106, 0.65))",
                "drop-shadow(0 0 24px rgba(255, 186, 110, 0.75))",
              ];

          root.animate(
            { clipPath, filter },
            {
              duration: TRANSITION_DURATION_MS,
              easing: "cubic-bezier(0.4, 0, 0.2, 1)",
              pseudoElement: toDark ? "::view-transition-new(root)" : "::view-transition-old(root)",
            }
          );
        })
        .catch(() => {
          // Ignore aborted transitions on rapid clicks
        });

      void transition.finished
        .finally(() => {
          delete root.dataset.themeTransition;
        })
        .catch(() => {
          delete root.dataset.themeTransition;
        });
    },
    [theme]
  );

  return (
    <ThemeContext.Provider
      value={{ theme, toggleTheme: switchable ? toggleTheme : undefined, switchable }}
    >
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme() {
  const context = useContext(ThemeContext);
  if (!context) {
    throw new Error("useTheme must be used within ThemeProvider");
  }
  return context;
}
