// The SDK's types, checked by tsc only (never run): a verb's parameters and its
// result come from sigs.gen.ts, and a mistake is a type error, not a 400.
import { booey, byText, type Ref } from "../clients/ts/index.ts";

export async function types(): Promise<void> {
  const t = await booey().open("https://example.com");
  const refs: Ref[] = await t.find("Add", { role: "button" });
  const r = refs[0] as Ref;
  const text: string = await t.gettext(r);
  await t.click(byText("Add", "button"));
  await t.snap({ all: true, chars: 2000 });
  // @ts-expect-error a ref goes there, not a string
  await t.click("e3");
  // @ts-expect-error snap has no --bogus
  await t.snap({ bogus: true });
  // @ts-expect-error gettext gives a string
  const n: number = await t.gettext(r);
  // @ts-expect-error pointer's action is click, down, move or up
  await t.pointer(r, "tap");
  const { total, found } = await t.batch((b) => {
    const q = b.find("Qty");
    b.fill(q, "2");
    return { total: b.gettext(q), found: q };
  });
  const s: string = total;
  const f: Ref[] = found;
  // @ts-expect-error a batch's getvalue is a string, not refs
  const wrong: Ref[] = (await t.batch((b) => ({ x: b.getvalue(r) }))).x;
  void [text, n, s, f, wrong];
}
