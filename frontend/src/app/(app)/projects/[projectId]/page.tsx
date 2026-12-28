import {ProjectPage} from "../../../../views/projects-page";

export default async function Page({params}: {params: Promise<{projectId: string}>}) {
  const {projectId} = await params;
  return <ProjectPage key={projectId} id={projectId} />;
}
