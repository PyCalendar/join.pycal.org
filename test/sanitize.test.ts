import { describe, expect, it } from "vitest";
import { sanitize, wordCount } from "../src/lib/sanitize";

describe("sanitize", () => {
  it.each([
    ["keeps allowed tags", "<p>Hi <strong>you</strong></p>", "<p>Hi <strong>you</strong></p>"],
    ["unwraps other tags", "<div><span>x</span></div>", "x"],
    [
      "keeps a marked adaptation with only its class",
      '<p>a <span class="adaptation x" id="i" style="color:red" onclick="y">b</span></p>',
      '<p>a <span class="adaptation">b</span></p>',
    ],
    ["unwraps a span with another class", '<p><span class="adaptations">b</span></p>', "<p>b</p>"],
    [
      "still cleans what an adaptation holds",
      '<span class="adaptation"><a href="javascript:x">l</a><script>s</script></span>',
      '<span class="adaptation"><a>l</a></span>',
    ],
    ["drops scripts with their text", "<p>a<script>alert(1)</script></p>", "<p>a</p>"],
    ["drops images and forms", '<p>a<img src="x"><form><input></form></p>', "<p>a</p>"],
    ["drops attributes", '<p class="x" onclick="y">a</p>', "<p>a</p>"],
    ["keeps heading ids", '<h2 id="s" class="c">S</h2>', '<h2 id="s">S</h2>'],
    ["drops ids elsewhere", '<p id="s">a</p>', "<p>a</p>"],
    [
      "drops a heading's link to itself",
      '<h2 id="s">S<a href="#s">#</a></h2>',
      '<h2 id="s">S</h2>',
    ],
    [
      "keeps https links",
      '<a href="https://x.example/a">x</a>',
      '<a href="https://x.example/a">x</a>',
    ],
    [
      "keeps mailto links",
      '<a href="mailto:team@pycal.org">t</a>',
      '<a href="mailto:team@pycal.org">t</a>',
    ],
    ["keeps fragments", '<a href="#s">s</a>', '<a href="#s">s</a>'],
    ["drops javascript links", '<a href="javascript:alert(1)">x</a>', "<a>x</a>"],
    ["drops data links", '<a href="data:text/html,x">x</a>', "<a>x</a>"],
    ["drops http links", '<a href="http://x.example/">x</a>', "<a>x</a>"],
    ["drops relative links with no page to resolve them", '<a href="/ai-policy">x</a>', "<a>x</a>"],
    ["removes comments", "<p>a<!-- c --></p>", "<p>a</p>"],
    ["removes the doctype", "<!DOCTYPE html><p>a</p>", "<p>a</p>"],
    ["collapses whitespace", "\n  <p>a\n    b</p>\n\t<p>c</p>\n", "<p>a b</p> <p>c</p>"],
  ])("%s", async (_, html, expected) => {
    expect(await sanitize(html)).toBe(expected);
  });

  it("keeps only a page's main and resolves its links against the page", async () => {
    const html = `<!DOCTYPE html><html><head><title>T</title></head><body>
      <nav><a href="/">pycal</a></nav>
      <header><h1>Code of Conduct</h1></header>
      <main><div class="prose"><p>See the <a href="/ai-policy">AI policy</a>.</p></div></main>
      <footer><p>Footer</p></footer></body></html>`;
    const page = new URL("https://pycal.org/code-of-conduct/");
    expect(await sanitize(html, { page })).toBe(
      '<p>See the <a href="https://pycal.org/ai-policy">AI policy</a>.</p>',
    );
  });
});

describe("wordCount", () => {
  it.each([
    ["", 0],
    ["<p>one two</p>", 2],
    ["<p>one</p><p>two</p>", 2],
    ["<li>a</li><li>b</li><li>c</li>", 3],
    ["<p>one <strong>two</strong> three</p>", 3],
  ])("counts %j as %i words", async (html, words) => {
    expect(await wordCount(html)).toBe(words);
  });
});
