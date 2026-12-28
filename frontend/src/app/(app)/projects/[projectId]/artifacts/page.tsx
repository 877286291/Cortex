import Link from "next/link";

import {ArtifactsPage} from "../../../../../views/artifacts-page";

export default async function Page({params}: {params: Promise<{projectId: string}>}) {
  const {projectId} = await params;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <Link className="text-muted mx-auto w-full max-w-5xl px-5 pt-5 text-sm hover:underline sm:px-10"
        href={"/projects/" + projectId}>← 返回项目</Link>
      <ArtifactsPage />
    </div>
  );
}
