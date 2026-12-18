import { ModelFamily } from "@engenox/contracts/service/v1/gateway";
import { err, ok } from "neverthrow";
import { describe, expect, it } from "vitest";
import type { CallInput, LiteLLMClient, ModelSpec } from "../src/client/litellm.js";
import { TokenBudgetStore } from "../src/middleware/tokenBudget.js";
import { runBrandProfileExtract } from "../src/seams/brandProfile.js";

function makeMockLlm(responseFactory: (input: CallInput) => ReturnType<LiteLLMClient["call"]>): LiteLLMClient {
  return {
    getSeamSpec: () => ({
      modelId: "groq/llama-3.1-8b-instant",
      family: ModelFamily.OPENAI,
      promptVersion: "extract.v3",
      seam: "extract"
    }),
    call: (input: CallInput, _spec: ModelSpec) => responseFactory(input)
  } as unknown as LiteLLMClient;
}

describe("runBrandProfileExtract (grounded extraction + anti-hallucination gate)", () => {
  const sampleInput = {
    tenantId: "tenant-giva-1",
    url: "https://web.giva.co/",
    pages: [
      {
        url: "https://web.giva.co/",
        title: "Buy Gold & Lab Grown Diamond Jewellery | Silver Jewellery Online | GIVA",
        metaDescription: "Shop certified 925 sterling silver necklaces, earrings, rings, and lab-grown diamond jewellery.",
        h1s: ["GIVA Fine Jewellery"],
        jsonLdSummary: "GIVA Jewellery — founded in 2019 by Ishendra Agarwal, Sachin Shetty, Aditya Labroo, and Nikita Prasad in Bengaluru, India.",
        textSnippet: "Offering 925 sterling silver, gold, and lab-grown diamond jewellery with a team of 500+ artisans."
      }
    ]
  };

  it("keeps verified grounded fields, evidence quotes, and 3 buyer queries", async () => {
    const llm = makeMockLlm(async () =>
      ok({
        content: JSON.stringify({
          name: "GIVA Jewellery",
          entityType: "Organization",
          description: "GIVA is a D2C fine jewellery brand offering 925 sterling silver, gold, and lab-grown diamond jewellery.",
          industry: "Fine Jewellery & D2C E-Commerce",
          founded: "2019",
          founders: ["Ishendra Agarwal", "Sachin Shetty", "Aditya Labroo", "Nikita Prasad"],
          headquarters: "Bengaluru, India",
          employees: "500+",
          buyerQueries: [
            "What are the best sterling silver and lab-grown diamond jewellery brands?",
            "What products and metals does GIVA Jewellery offer?",
            "Compare GIVA Jewellery vs CaratLane and BlueStone for sterling silver."
          ],
          evidence: {
            founded: { quote: "founded in 2019", sourceUrl: "https://web.giva.co/" },
            headquarters: { quote: "Bengaluru, India", sourceUrl: "https://web.giva.co/" }
          }
        }),
        usage: { promptTokens: 200, completionTokens: 150, totalTokens: 350 }
      })
    );

    const res = await runBrandProfileExtract(sampleInput, {
      llm,
      budget: new TokenBudgetStore(100_000)
    });

    expect(res.live).toBe(true);
    expect(res.modelId).toBe("groq/llama-3.1-8b-instant");
    expect(res.profile).toMatchObject({
      name: "GIVA Jewellery",
      entityType: "Organization",
      industry: "Fine Jewellery & D2C E-Commerce",
      founded: "2019",
      founders: ["Ishendra Agarwal", "Sachin Shetty", "Aditya Labroo", "Nikita Prasad"],
      headquarters: "Bengaluru, India",
      employees: "500+"
    });
    expect(res.profile.buyerQueries).toHaveLength(3);
    expect(res.evidence.founded?.quote).toBe("founded in 2019");
    expect(res.evidence.headquarters?.quote).toBe("Bengaluru, India");
  });

  it("strips hallucinated founded year, founders, headquarters, and employees not in crawled corpus", async () => {
    const llm = makeMockLlm(async () =>
      ok({
        content: JSON.stringify({
          name: "Minimal Store",
          entityType: "Organization",
          description: "Minimal online store.",
          industry: "Retail & E-Commerce",
          founded: "1998",
          founders: ["Jane Hallucinated", "Bob Fake"],
          headquarters: "Austin, TX, USA",
          employees: "250-500",
          buyerQueries: ["Best online retail brands right now?"],
          evidence: {
            founded: { quote: "founded in 1998", sourceUrl: "https://minimal.example/" }
          }
        }),
        usage: { promptTokens: 100, completionTokens: 80, totalTokens: 180 }
      })
    );

    const res = await runBrandProfileExtract(
      {
        tenantId: "tenant-min-1",
        url: "https://minimal.example/",
        pages: [
          {
            url: "https://minimal.example/",
            title: "Minimal Store",
            metaDescription: "Minimal online store selling ceramics.",
            textSnippet: "Handcrafted ceramics shipped nationwide."
          }
        ]
      },
      { llm, budget: new TokenBudgetStore(100_000) }
    );

    expect(res.live).toBe(true);
    expect(res.profile.name).toBe("Minimal Store");
    expect(res.profile.founded).toBeUndefined();
    expect(res.profile.founders).toBeUndefined();
    expect(res.profile.headquarters).toBeUndefined();
    expect(res.profile.employees).toBeUndefined();
    expect(res.evidence.founded).toBeUndefined();
  });

  it("degrades cleanly to live:false when LLM fails or budget is exhausted", async () => {
    const failLlm = makeMockLlm(async () =>
      err({ kind: "provider-error" as const, message: "upstream 503", retryable: true })
    );

    const errRes = await runBrandProfileExtract(sampleInput, {
      llm: failLlm,
      budget: new TokenBudgetStore(100_000)
    });
    expect(errRes).toEqual({ live: false, profile: {}, evidence: {} });

    const okLlm = makeMockLlm(async () =>
      ok({ content: "{}", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } })
    );
    const budgetRes = await runBrandProfileExtract(sampleInput, {
      llm: okLlm,
      budget: new TokenBudgetStore(0, () => 0)
    });
    expect(budgetRes).toEqual({ live: false, profile: {}, evidence: {} });
  });
});
