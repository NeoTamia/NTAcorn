import type { CreateTodo, UpdateTodo } from "@neotamia/monorepo-template-contracts";
import { unwrap } from "@neotamia/monorepo-template-api-client";

export function useTodosApi() {
  const todos = useApi().api.v1.todos;

  return {
    list: () => unwrap(todos.get()),
    create: (input: CreateTodo) => unwrap(todos.post(input)),
    update: (id: string, input: UpdateTodo) => unwrap(todos({ id }).patch(input)),
    async remove(id: string): Promise<void> {
      await unwrap(todos({ id }).delete());
    },
  };
}
