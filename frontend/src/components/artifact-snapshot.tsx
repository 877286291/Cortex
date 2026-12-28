"use client";

import {useEffect, useState} from "react";

import {versionUrl, type Version} from "../lib/artifacts";
import {isImageFile} from "./workspace-tree/helpers";

export function textFile(path: string) {
  return /\.(md|txt|json|csv|tsv|py|html?|[jt]sx?|css|xml|ya?ml|sql|log|sh)$/i.test(path);
}

export function Snapshot({item, thread}: {item: Version; thread?: string}) {
  const [text, setText] = useState("正在读取版本…");
  const [image, setImage] = useState("");
  const picture = isImageFile(item.path);
  const supported = picture ? item.size <= 10 * 1024 * 1024 : item.size <= 256 * 1024 && textFile(item.path);
  useEffect(() => {
    if (!supported) return;
    const controller = new AbortController();
    let url = "";
    async function load() {
      try {
        const res = await fetch(versionUrl(item.id, thread), {signal: controller.signal});
        if (!res.ok) throw new Error();
        if (picture) {
          const blob = await res.blob();
          if (controller.signal.aborted) return;
          url = URL.createObjectURL(blob);
          setImage(url);
        } else {
          setText((await res.text()) || "空文件");
        }
      } catch {
        if (!controller.signal.aborted) setText("读取失败，请刷新后重试");
      }
    }
    void load();
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [item.id, picture, supported, thread]);

  if (!supported) return <p className="text-muted py-3 text-sm">请下载此版本查看完整内容。</p>;
  if (image) return (
    // eslint-disable-next-line @next/next/no-img-element -- local snapshot blob
    <img src={image} alt={item.path} className="max-h-80 max-w-full object-contain" />
  );
  return <pre className="bg-background max-h-72 overflow-auto rounded-lg p-3 text-xs leading-5 whitespace-pre-wrap">{text}</pre>;
}
