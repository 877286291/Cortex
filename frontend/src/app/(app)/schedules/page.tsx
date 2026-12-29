"use client";

import {ArrowLeft} from "@gravity-ui/icons";
import {useState} from "react";

import {Connectors} from "../../../components/connectors";
import {Schedules} from "../../../components/schedules";
import {SectionPage} from "../../../components/section-page";
import type {Connector} from "../../../lib/connectors";

export default function SchedulesPage() {
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [weekly, setWeekly] = useState<Connector>();

  if (sourcesOpen) return (
    <SectionPage title="数据源" beforeTitle={
      <button className="cortex-secondary" onClick={() => setSourcesOpen(false)}>
        <ArrowLeft aria-hidden />返回定时任务
      </button>
    }>
      <Connectors weekly={item => { setWeekly(item); setSourcesOpen(false); }} />
    </SectionPage>
  );

  return (
    <SectionPage title="定时任务">
      <Schedules weekly={weekly} openSources={() => { setWeekly(undefined); setSourcesOpen(true); }} />
    </SectionPage>
  );
}
