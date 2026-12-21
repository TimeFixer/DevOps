/* global window, document */
import chromium from '@sparticuz/chromium';
import { chromium as pwChromium } from 'playwright-core';

async function launchBrowser() {
  if (process.env.VERCEL) {
    chromium.setGraphicsMode = false;
    const executablePath = await chromium.executablePath();
    return pwChromium.launch({
      args: chromium.args,
      executablePath,
      headless: true
    });
  }

  if (process.env.LOCAL_CHROMIUM_PATH) {
    return pwChromium.launch({
      executablePath: process.env.LOCAL_CHROMIUM_PATH,
      args: ['--no-sandbox'],
      headless: true
    });
  }

  // В локальном dev используем браузер из уже установленного playwright
  const { chromium: localChromium } = await import('playwright');
  return localChromium.launch({ headless: true });
}

export async function scrapePage(targetUrl) {
  const browser = await launchBrowser();
  try {
    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (compatible; QuotesCloudWorker/1.0)'
    });
    const page = await context.newPage();

    const response = await page.goto(targetUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 25000
    });

    if (!response) {
      throw new Error('No HTTP response received from target URL');
    }
    if (response.status() >= 400) {
      throw new Error(`Target returned HTTP ${response.status()}`);
    }

    // Даём JS-страницам отрисовать первичный контент
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});

    // Прокручиваем страницу до дна (как в src/index.js), но с предохранителем от бесконечного цикла
    if (targetUrl.includes('/scroll')) {
      await page.waitForSelector('.quote', { timeout: 8000 }).catch(() => {});
      for (let i = 0; i < 20; i += 1) {
        const prevHeight = await page.evaluate(() => document.body.scrollHeight);
        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        await page.waitForTimeout(800);
        const nextHeight = await page.evaluate(() => document.body.scrollHeight);
        if (nextHeight === prevHeight) break;
      }
    }

    const extracted = await page.evaluate(() => {
      const title = document.title || '';
      const metaDesc = document.querySelector('meta[name="description"]')?.getAttribute('content') || '';

      const quoteNodes = Array.from(document.querySelectorAll('.quote'));
      const quotes = quoteNodes
        .map((node) => {
          const text = node.querySelector('.text')?.textContent?.trim() || '';
          const author = node.querySelector('.author')?.textContent?.trim() || '';
          const tags = Array.from(node.querySelectorAll('.tags .tag'))
            .map((t) => t.textContent?.trim())
            .filter(Boolean);
          return text ? { text, author, tags } : null;
        })
        .filter(Boolean);

      const headings = Array.from(document.querySelectorAll('h1, h2, h3'))
        .map((el) => el.textContent?.replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .slice(0, 15);

      const paragraphs = Array.from(document.querySelectorAll('p'))
        .map((el) => el.textContent?.replace(/\s+/g, ' ').trim())
        .filter((t) => t && t.length > 20)
        .slice(0, 8);

      const links = Array.from(document.querySelectorAll('a[href]'))
        .map((a) => ({
          text: a.textContent?.replace(/\s+/g, ' ').trim() || a.href,
          href: a.href
        }))
        .filter((l) => l.href.startsWith('http'))
        .slice(0, 20);

      return {
        title,
        description: metaDesc,
        mode: quotes.length > 0 ? 'quotes' : 'generic',
        quotes,
        headings,
        paragraphs,
        links,
        counts: {
          quotes: quotes.length,
          headings: headings.length,
          links: links.length
        }
      };
    });

    return {
      url: targetUrl,
      finalUrl: page.url(),
      httpStatus: response.status(),
      scrapedAt: new Date().toISOString(),
      ...extracted
    };
  } finally {
    await browser.close().catch(() => {});
  }
}
