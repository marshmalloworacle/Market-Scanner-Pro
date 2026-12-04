import sys, asyncio
from playwright.async_api import async_playwright

BASE = sys.argv[1]; OUT = sys.argv[2]

async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch()
        errs = []
        for theme in ("dark", "light"):
            ctx = await b.new_context(viewport={"width": 1440, "height": 900}, device_scale_factor=1)
            pg = await ctx.new_page()
            pg.on("pageerror", lambda e: errs.append(("pageerror", str(e))))
            pg.on("console", lambda m: errs.append(("console", m.text)) if m.type == "error" else None)
            await pg.goto(BASE)
            await pg.wait_for_timeout(1500)
            await pg.evaluate("fetch('/api/settings',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({theme:'%s'})})" % theme)
            await pg.reload()
            await pg.wait_for_timeout(2500)
            for page in ("overview", "volume", "exchanges", "signals", "data", "settings"):
                await pg.click(f'#nav button[data-p="{page}"]')
                await pg.wait_for_timeout(1500)
                await pg.screenshot(path=f"{OUT}/{theme}-{page}.png", full_page=False)
            await ctx.close()
        await b.close()
        print("ERRORS:", errs if errs else "none")

asyncio.run(main())
