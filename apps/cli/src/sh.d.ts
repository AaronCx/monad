/** Shell scripts imported with `with { type: "text" }` resolve to their contents as a string, also in a compiled program. */
declare module "*.sh" {
  const text: string;
  export default text;
}
