import { Type, type Static, type StaticDecode } from "typebox";
import { Format } from "typebox/format";

// TypeBox 1 ships its own uuid and date-time checks; keep the contract's original rules.
Format.Set("uuid", value => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value));
Format.Set("date-time", value => !Number.isNaN(Date.parse(value)));

// ISO 8601 string on the wire, Date in code: Elysia encodes it in responses and the Eden client
// (parseDate) hands it back as a Date.
export const DateTimeSchema = Type.Codec(Type.String({ format: "date-time" }))
  .Decode(value => new Date(value))
  .Encode((value: Date) => value.toISOString());

export const TodoSchema = Type.Object(
  {
    id: Type.String({ format: "uuid" }),
    title: Type.String({ minLength: 1, maxLength: 200 }),
    completed: Type.Boolean(),
    createdAt: DateTimeSchema,
    updatedAt: DateTimeSchema,
  },
  { additionalProperties: false }
);

export const TodoIdParamsSchema = Type.Object({ id: Type.String({ format: "uuid" }) }, { additionalProperties: false });

export const CreateTodoSchema = Type.Object(
  { title: Type.String({ minLength: 1, maxLength: 200, pattern: ".*\\S.*" }) },
  { additionalProperties: false }
);

export const UpdateTodoSchema = Type.Partial(
  Type.Object(
    {
      title: Type.String({ minLength: 1, maxLength: 200, pattern: ".*\\S.*" }),
      completed: Type.Boolean(),
    },
    { additionalProperties: false }
  ),
  { minProperties: 1 }
);

export const TodoListSchema = Type.Array(TodoSchema);

// RFC 9457 problem document. `code` is the stable token clients dispatch on, `type` its slug and
// `title` its summary; `detail` only describes this occurrence. Extension members are allowed.
export const ApiProblemSchema = Type.Object({
  type: Type.String(),
  code: Type.String(),
  title: Type.String(),
  status: Type.Integer(),
  detail: Type.Optional(Type.String()),
  instance: Type.Optional(Type.String()),
  requestId: Type.Optional(Type.String()),
});

export type Todo = StaticDecode<typeof TodoSchema>;
export type CreateTodo = Static<typeof CreateTodoSchema>;
export type UpdateTodo = Static<typeof UpdateTodoSchema>;
export type ApiProblem = Static<typeof ApiProblemSchema>;
