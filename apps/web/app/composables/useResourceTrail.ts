/** Loads the environment and project above a resource, for breadcrumbs. */
export function useResourceTrail(environmentId: () => string | undefined) {
  const environment = useApiData(
    () => `environment:${environmentId() ?? "none"}`,
    async api => {
      const id = environmentId();
      return id ? api.api.v1.environments({ environmentId: id }).get() : { data: null, error: null };
    }
  );
  const projectId = computed(() => environment.data.value?.projectId);
  const project = useApiData(
    () => `project:${projectId.value ?? "none"}`,
    async api =>
      projectId.value ? api.api.v1.projects({ projectId: projectId.value }).get() : { data: null, error: null }
  );

  return computed(() => {
    const items: { label: string; to?: string | undefined }[] = [{ label: "Projects", to: "/" }];
    const projectData = project.data.value;
    const environmentData = environment.data.value;
    if (projectData) items.push({ label: projectData.name, to: `/projects/${projectData.id}` });
    if (projectData && environmentData) {
      items.push({ label: environmentData.name, to: `/projects/${projectData.id}?env=${environmentData.slug}` });
    }
    return items;
  });
}
