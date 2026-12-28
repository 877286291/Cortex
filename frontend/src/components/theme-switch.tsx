"use client";

import {Display, Moon, Sun} from "@gravity-ui/icons";
import {Dropdown, Label} from "@heroui/react";
import {useSyncExternalStore} from "react";

const themes = [
  {id: "system", label: "跟随系统", Icon: Display},
  {id: "light", label: "浅色", Icon: Sun},
  {id: "dark", label: "深色", Icon: Moon},
] as const;
type Theme = (typeof themes)[number]["id"];

function currentTheme(): Theme {
  const value = document.documentElement.dataset.appearance;
  return value === "dark" || value === "light" ? value : "system";
}

function applyTheme(value: Theme) {
  const root = document.documentElement;
  const dark = value === "dark" || (value === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  root.dataset.appearance = value;
  root.classList.toggle("dark", dark);
}

function subscribe(update: () => void) {
  const media = matchMedia("(prefers-color-scheme: dark)");
  const syncSystem = () => applyTheme(currentTheme());
  const syncTabs = (event: StorageEvent) => {
    if (event.key !== "cortex-theme" && event.key !== null) return;
    const value = event.newValue;
    applyTheme(value === "light" || value === "dark" ? value : "system");
    update();
  };
  syncSystem();
  media.addEventListener("change", syncSystem);
  window.addEventListener("storage", syncTabs);
  window.addEventListener("cortex-theme", update);
  return () => {
    media.removeEventListener("change", syncSystem);
    window.removeEventListener("storage", syncTabs);
    window.removeEventListener("cortex-theme", update);
  };
}

function chooseTheme(value: Theme) {
  applyTheme(value);
  try {
    localStorage.setItem("cortex-theme", value);
  } catch {
    // The selection still works for this document with storage blocked.
  }
  window.dispatchEvent(new Event("cortex-theme"));
}

export function ThemeSwitch() {
  const theme = useSyncExternalStore(subscribe, currentTheme, () => "system" as const);
  const active = themes.find((option) => option.id === theme)!;
  return (
    <Dropdown>
      <Dropdown.Trigger
        aria-label={`切换主题，当前为${active.label}`}
        className="text-muted hover:text-foreground hover:bg-default focus-visible:outline-focus grid size-9 shrink-0 place-items-center rounded-full transition-colors focus-visible:outline-2"
      >
        <active.Icon aria-hidden className="size-[18px]" />
      </Dropdown.Trigger>
      <Dropdown.Popover placement="bottom end" className="w-40">
        <Dropdown.Menu aria-label="主题" selectionMode="single" selectedKeys={[theme]}>
          {themes.map(({id, label, Icon}) => (
            <Dropdown.Item id={id} key={id} textValue={label} onPress={() => chooseTheme(id)}>
              <Icon className="size-4" aria-hidden />
              <Label>{label}</Label>
              <Dropdown.ItemIndicator />
            </Dropdown.Item>
          ))}
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
  );
}
