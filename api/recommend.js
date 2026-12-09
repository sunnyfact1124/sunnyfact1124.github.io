const rateLimits = new Map();
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 8;

const dishSchema = {
  type: "object",
  additionalProperties: false,
  required: ["dishes"],
  properties: {
    dishes: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "emoji", "score", "tags", "reason", "stats"],
        properties: {
          name: { type: "string" },
          emoji: { type: "string" },
          score: { type: "integer" },
          tags: { type: "array", items: { type: "string" } },
          reason: { type: "string" },
          stats: {
            type: "object",
            additionalProperties: false,
            required: ["spicy", "moist", "hearty"],
            properties: {
              spicy: { type: "integer" },
              moist: { type: "integer" },
              hearty: { type: "integer" }
            }
          }
        }
      }
    }
  }
};

function getClientKey(req) {
  const forwardedFor = req.headers["x-forwarded-for"];
  if (typeof forwardedFor === "string" && forwardedFor) {
    return forwardedFor.split(",")[0].trim();
  }
  return req.socket?.remoteAddress || "unknown";
}

function isRateLimited(key) {
  const now = Date.now();
  for (const [clientKey, entry] of rateLimits) {
    if (now - entry.startedAt >= RATE_LIMIT_WINDOW_MS) rateLimits.delete(clientKey);
  }

  const entry = rateLimits.get(key);
  if (!entry || now - entry.startedAt >= RATE_LIMIT_WINDOW_MS) {
    rateLimits.set(key, { startedAt: now, count: 1 });
    return false;
  }
  if (entry.count >= RATE_LIMIT_MAX_REQUESTS) return true;
  entry.count += 1;
  return false;
}

function extractText(response) {
  if (typeof response.output_text === "string") return response.output_text;
  return (response.output || [])
    .flatMap(item => item.content || [])
    .filter(item => item.type === "output_text")
    .map(item => item.text)
    .join("\n");
}

function extractSources(response) {
  const sources = new Map();
  for (const item of response.output || []) {
    for (const content of item.content || []) {
      for (const annotation of content.annotations || []) {
        if (annotation.type !== "url_citation" || !annotation.url) continue;
        try {
          const url = new URL(annotation.url);
          if (url.protocol !== "https:") continue;
          sources.set(url.href, {
            title: String(annotation.title || url.hostname).slice(0, 160),
            url: url.href
          });
        } catch {
          // Ignore malformed citation URLs returned by the upstream service.
        }
      }
    }
  }
  return [...sources.values()].slice(0, 8);
}

function validateDishes(value) {
  if (!value || !Array.isArray(value.dishes) || value.dishes.length !== 5) {
    throw new Error("AI가 올바른 추천 목록을 반환하지 않았습니다.");
  }

  const gradients = [
    "from-amber-600/80 to-orange-800/80",
    "from-rose-600/80 to-red-800/80",
    "from-emerald-600/80 to-teal-800/80",
    "from-purple-600/80 to-fuchsia-800/80",
    "from-yellow-600/80 to-amber-800/80"
  ];
  const seenNames = new Set();
  const dishes = value.dishes.map((dish, index) => {
    if (!dish || typeof dish.name !== "string" || typeof dish.reason !== "string") {
      throw new Error("AI 추천 결과에 필수 정보가 없습니다.");
    }
    const name = dish.name.trim().slice(0, 80);
    const normalizedName = name.normalize("NFKC").toLowerCase();
    if (!name || seenNames.has(normalizedName)) {
      throw new Error("AI 추천 결과에 비어 있거나 중복된 안주가 있습니다.");
    }
    seenNames.add(normalizedName);

    const score = Number(dish.score);
    const stats = dish.stats || {};
    if (!Number.isInteger(score) || score < 1 || score > 100) {
      throw new Error("AI 추천 점수가 올바르지 않습니다.");
    }
    for (const key of ["spicy", "moist", "hearty"]) {
      if (!Number.isInteger(stats[key]) || stats[key] < 0 || stats[key] > 100) {
        throw new Error("AI 추천 상세 점수가 올바르지 않습니다.");
      }
    }

    return {
      name,
      emoji: typeof dish.emoji === "string" ? dish.emoji.slice(0, 8) : "🍽️",
      score,
      tags: Array.isArray(dish.tags)
        ? dish.tags.filter(tag => typeof tag === "string").slice(0, 4).map(tag => tag.slice(0, 30))
        : [],
      reason: dish.reason.trim().slice(0, 500),
      stats: {
        spicy: stats.spicy,
        moist: stats.moist,
        hearty: stats.hearty
      },
      grad: gradients[index]
    };
  });

  return dishes.sort((a, b) => b.score - a.score);
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "POST 요청만 사용할 수 있습니다." });
  }
  if (!process.env.OPENAI_API_KEY) {
    return res.status(503).json({ error: "AI 추천 서버가 아직 설정되지 않았습니다." });
  }
  if (isRateLimited(getClientKey(req))) {
    res.setHeader("Retry-After", "60");
    return res.status(429).json({ error: "요청이 너무 많습니다. 잠시 후 다시 시도해 주세요." });
  }

  let body = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      return res.status(400).json({ error: "요청 형식이 올바르지 않습니다." });
    }
  }
  const drink = typeof body?.drink === "string" ? body.drink.trim() : "";
  if (!drink || drink.length > 80) {
    return res.status(400).json({ error: "술 이름을 1~80자로 입력해 주세요." });
  }
  const researchDrink = body?.researchDrink === true;
  const drinkResearchInstruction = researchDrink
    ? "이 술은 목록에 없는 입력입니다. 웹 검색으로 정확한 제품이나 술 종류를 먼저 확인하고, 검색 결과에서 확인되는 재료와 향·맛 특성을 바탕으로 추천하세요. 도수나 특징을 추측하지 말고, 정확한 정보를 찾을 수 없으면 확인 가능한 정보만 사용하세요."
    : "웹 검색으로 입력된 술의 종류와 특징을 확인한 뒤 추천하세요.";

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45000);
  try {
    const upstream = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: process.env.OPENAI_MODEL || "gpt-6.2-astra",
        store: false,
        tools: [{ type: "web_search", search_context_size: "medium" }],
        tool_choice: "required",
        input: [
          {
            role: "system",
            content: `당신은 한국 술자리 음식 페어링 전문가입니다. 웹 검색 도구를 반드시 사용하세요. ${drinkResearchInstruction} 검색 근거에 기반해 입력된 술과 잘 어울리는 서로 다른 한국/대중 안주 5가지를 찾아 순위를 매기세요. 검색 결과에 없는 사실이나 존재하지 않는 출처를 만들지 마세요. 점수는 궁합을 설명하기 위한 참고용 점수입니다. 결과는 지정된 JSON 스키마로만 반환하세요.`
          },
          {
            role: "user",
            content: `술: ${drink}\n한국어로 안주 5개를 추천해 주세요. 각 안주는 이름, 짧은 이모지, 궁합 점수(1~100), 짧은 태그 2~4개, 이 술과 어울리는 이유, 매운맛/촉촉함/든든함 점수(0~100)를 포함하세요. 점수 순으로 정렬하고, 이름이 서로 겹치지 않게 해 주세요.`
          }
        ],
        text: {
          format: {
            type: "json_schema",
            name: "anju_pairing_recommendations",
            strict: true,
            schema: dishSchema
          }
        },
        max_output_tokens: 1800
      }),
      signal: controller.signal
    });

    if (!upstream.ok) {
      const details = await upstream.text();
      console.error("OpenAI recommendation request failed:", upstream.status, details.slice(0, 1000));
      return res.status(502).json({ error: "AI 검색에 실패했습니다. 잠시 후 다시 시도해 주세요." });
    }

    const response = await upstream.json();
    const outputText = extractText(response);
    if (!outputText) {
      console.error("OpenAI recommendation response did not contain text.");
      return res.status(502).json({ error: "AI가 추천 결과를 반환하지 않았습니다. 다시 시도해 주세요." });
    }

    let parsed;
    try {
      parsed = JSON.parse(outputText);
    } catch {
      console.error("OpenAI recommendation response was not valid JSON.");
      return res.status(502).json({ error: "AI 추천 결과를 읽지 못했습니다. 다시 시도해 주세요." });
    }

    let dishes;
    try {
      dishes = validateDishes(parsed);
    } catch (error) {
      console.error("OpenAI recommendation data validation failed:", error);
      return res.status(502).json({ error: "AI 추천 결과를 검증하지 못했습니다. 다시 시도해 주세요." });
    }

    return res.status(200).json({
      dishes,
      sources: extractSources(response)
    });
  } catch (error) {
    if (error.name === "AbortError") {
      return res.status(504).json({ error: "AI 검색 시간이 초과되었습니다. 다시 시도해 주세요." });
    }
    console.error("Recommendation API failed:", error);
    return res.status(502).json({ error: "AI 추천 서버에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요." });
  } finally {
    clearTimeout(timeout);
  }
};
