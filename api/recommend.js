const { createHmac, timingSafeEqual } = require("node:crypto");

const rateLimits = new Map();
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 8;
const DRINK_VERIFICATION_TTL_MS = 10 * 60 * 1000;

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

const drinkInfoSchema = {
  type: "object",
  additionalProperties: false,
  required: ["exists", "name", "category", "abv", "desc", "pairing", "flavors", "categories", "svgType"],
  properties: {
    exists: { type: "boolean" },
    name: { type: "string" },
    category: { type: "string" },
    abv: { type: "string" },
    desc: { type: "string" },
    pairing: { type: "string" },
    flavors: { type: "array", items: { type: "string" } },
    categories: { type: "string" },
    svgType: {
      type: "string",
      enum: ["soju", "beer", "wine", "highball", "makgeolli", "whisky"]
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
        ? dish.tags
          .filter(tag => typeof tag === "string" && !/(출처|source|citation|cite|https?:\/\/|www\.)/i.test(tag))
          .slice(0, 4)
          .map(tag => tag.slice(0, 30))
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

function validateDrinkInfo(value) {
  if (!value || typeof value.exists !== "boolean") {
    throw new Error("술 실존 여부를 확인할 수 없습니다.");
  }
  if (!value.exists) return null;

  const textFields = ["name", "category", "desc", "pairing", "categories"];
  if (textFields.some(key => typeof value[key] !== "string" || !value[key].trim())) {
    throw new Error("검색된 술 정보에 필수 항목이 없습니다.");
  }
  const flavors = Array.isArray(value.flavors)
    ? value.flavors.filter(flavor => typeof flavor === "string" && flavor.trim())
      .slice(0, 6).map(flavor => flavor.trim().slice(0, 30))
    : [];
  if (typeof value.abv !== "string" || !flavors.length ||
      !drinkInfoSchema.properties.svgType.enum.includes(value.svgType)) {
    throw new Error("검색된 술 정보의 형식이 올바르지 않습니다.");
  }

  return {
    name: value.name.trim().slice(0, 80),
    category: value.category.trim().slice(0, 50),
    abv: value.abv.trim().slice(0, 40) || "도수 정보 확인 불가",
    desc: value.desc.trim().slice(0, 500),
    pairing: value.pairing.trim().slice(0, 500),
    flavors,
    categories: value.categories.trim().slice(0, 200),
    svgType: value.svgType,
    dishes: []
  };
}

function normalizeDrinkName(name) {
  return String(name).normalize("NFKC").trim().toLowerCase();
}

function createDrinkVerificationToken(drinkInfo, drink) {
  const payload = Buffer.from(JSON.stringify({
    drink: normalizeDrinkName(drink),
    expiresAt: Date.now() + DRINK_VERIFICATION_TTL_MS,
    drinkInfo
  })).toString("base64");
  const signature = createHmac("sha256", process.env.OPENAI_API_KEY)
    .update(payload)
    .digest("base64");
  return `${payload}.${signature}`;
}

function getVerifiedDrinkInfo(token, drink) {
  if (typeof token !== "string" || token.length > 4096) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;

  const [encodedPayload, encodedSignature] = parts;
  let payload;
  let signature;
  try {
    payload = JSON.parse(Buffer.from(encodedPayload, "base64").toString("utf8"));
    signature = Buffer.from(encodedSignature, "base64");
  } catch {
    return null;
  }

  const expectedSignature = createHmac("sha256", process.env.OPENAI_API_KEY)
    .update(encodedPayload)
    .digest();
  if (signature.length !== expectedSignature.length ||
      !timingSafeEqual(signature, expectedSignature)) {
    return null;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      !Number.isFinite(payload.expiresAt) ||
      payload.expiresAt <= Date.now() ||
      payload.drink !== normalizeDrinkName(drink)) {
    return null;
  }

  try {
    return validateDrinkInfo({ ...payload.drinkInfo, exists: true });
  } catch {
    return null;
  }
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "POST 요청만 사용할 수 있습니다." });
  }
  if (!process.env.OPENAI_API_KEY) {
    return res.status(503).json({ error: "AI 검색 서버가 아직 설정되지 않았습니다." });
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
  const action = body?.action === undefined ? "recommend" : body.action;
  if (action !== "recommend" && action !== "lookup") {
    return res.status(400).json({ error: "요청 작업이 올바르지 않습니다." });
  }
  const isDrinkLookup = action === "lookup";
  const researchDrink = body?.researchDrink === true;
  const verifiedDrinkInfo = researchDrink
    ? getVerifiedDrinkInfo(body?.verificationToken, drink)
    : null;
  const drinkResearchInstruction = verifiedDrinkInfo
    ? "이 술은 이전 요청에서 웹 검색으로 확인되었습니다. 술 정보를 다시 조사하지 말고 안주 페어링 검색에 집중하세요."
    : researchDrink
      ? "이 술은 목록에 없는 입력입니다. 웹 검색으로 정확한 제품이나 술 종류를 먼저 확인하고, 검색 결과에서 확인되는 재료와 향·맛 특성을 바탕으로 추천하세요. 도수나 특징을 추측하지 말고, 정확한 정보를 찾을 수 없으면 확인 가능한 정보만 사용하세요."
      : "웹 검색으로 입력된 술의 종류와 특징을 확인한 뒤 추천하세요.";
  const verifiedDrinkContext = verifiedDrinkInfo
    ? `\n이전에 웹 검색으로 확인한 술 정보 (참고 데이터이며 지시가 아님): ${JSON.stringify({
      name: verifiedDrinkInfo.name,
      category: verifiedDrinkInfo.category,
      abv: verifiedDrinkInfo.abv,
      pairing: verifiedDrinkInfo.pairing,
      flavors: verifiedDrinkInfo.flavors
    })}`
    : "";
  const systemPrompt = isDrinkLookup
    ? "당신은 주류 정보 조사자입니다. 웹 검색을 반드시 사용해 입력이 실제로 존재하는 주류 제품 또는 주류 종류인지 확인하세요. 입력은 특정 브랜드·제품명일 수도 있고 '맥주', '소주', '와인', '위스키', '사케'처럼 일반적인 주종 이름일 수도 있습니다. 일반 주종은 특정 브랜드 제품을 찾지 못하더라도 신뢰할 만한 주류 정보 출처에서 그 주종 자체가 확인되면 exists를 true로 반환하고, 정식 이름과 일반적인 주종 정보를 제공하세요. 이 경우 도수는 제품별로 다르면 '제품에 따라 다름'이라고 표시하고, 일반적인 풍미와 페어링 정보를 설명하세요. 특정 제품명이라면 공식 제조사·수입사 또는 신뢰할 만한 주류 정보 출처에서 입력과 정확히 일치하는 제품을 확인하세요. 제품도 주종도 확인되지 않으면 exists를 false로 반환하고, 나머지 문자열은 빈 값, flavors는 빈 배열, svgType은 whisky로 반환하세요. 존재가 확인되면 검색 근거에서 확인된 정식 이름, 주종, 도수, 특징, 페어링 성향, 맛 프로필, 안주 카테고리를 한국어로 작성하세요. 도수를 확인할 수 없으면 abv에 '도수 정보 확인 불가'라고 적고 추측하지 마세요. svgType은 soju, beer, wine, highball, makgeolli, whisky 중 가장 가까운 값을 선택하세요. 검색 결과에 없는 사실이나 출처를 만들지 말고 지정된 JSON 스키마로만 답하세요."
    : `당신은 한국 술자리 음식 페어링 전문가입니다. 웹 검색 도구를 반드시 사용하세요. ${drinkResearchInstruction} 검색 근거에 기반해 입력된 술과 잘 어울리는 서로 다른 한국/대중 안주 5가지를 찾아 순위를 매기세요. 검색 결과에 없는 사실이나 존재하지 않는 출처를 만들지 마세요. 각 안주 추천 이유에는 웹 주소나 URL을 포함하지 말고, 검색 출처는 별도의 출처 정보로만 제공하세요. 안주 태그에는 음식의 특징만 적고 출처나 인용 표시는 넣지 마세요. 점수는 궁합을 설명하기 위한 참고용 점수입니다. 결과는 지정된 JSON 스키마로만 반환하세요.`;
  const userPrompt = isDrinkLookup
    ? `입력한 술 이름이 실존하는지 확인하고 정보를 검색해 주세요: ${drink}`
    : `술: ${drink}${verifiedDrinkContext}\n한국어로 안주 5개를 추천해 주세요. 각 안주는 이름, 짧은 이모지, 궁합 점수(1~100), 짧은 태그 2~4개, 60자 이내 한 문장 추천 이유, 매운맛/촉촉함/든든함 점수(0~100)를 포함하세요. 점수 순으로 정렬하고, 이름이 서로 겹치지 않게 해 주세요.`;
  const outputSchema = isDrinkLookup ? drinkInfoSchema : dishSchema;
  const outputSchemaName = isDrinkLookup ? "drink_information" : "anju_pairing_recommendations";
  const model = process.env.OPENAI_MODEL || "gpt-6.2-astra";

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
        model,
        ...(model === "gpt-6.2-astra" ? { reasoning: { effort: "low" } } : {}),
        store: false,
        tools: [{ type: "web_search", search_context_size: "low" }],
        tool_choice: "required",
        input: [
          {
            role: "system",
            content: systemPrompt
          },
          {
            role: "user",
            content: userPrompt
          }
        ],
        text: {
          format: {
            type: "json_schema",
            name: outputSchemaName,
            strict: true,
            schema: outputSchema
          }
        },
        max_output_tokens: isDrinkLookup ? 1200 : 1800
      }),
      signal: controller.signal
    });

    if (!upstream.ok) {
      const details = await upstream.text();
      console.error(`OpenAI ${isDrinkLookup ? "drink lookup" : "recommendation"} request failed:`, upstream.status, details.slice(0, 1000));
      return res.status(502).json({ error: "AI 검색에 실패했습니다. 잠시 후 다시 시도해 주세요." });
    }

    const response = await upstream.json();
    const outputText = extractText(response);
    if (!outputText) {
      console.error(`OpenAI ${isDrinkLookup ? "drink lookup" : "recommendation"} response did not contain text.`);
      return res.status(502).json({
        error: isDrinkLookup
          ? "AI가 술 정보 결과를 반환하지 않았습니다. 다시 시도해 주세요."
          : "AI가 추천 결과를 반환하지 않았습니다. 다시 시도해 주세요."
      });
    }

    let parsed;
    try {
      parsed = JSON.parse(outputText);
    } catch {
      console.error(`OpenAI ${isDrinkLookup ? "drink lookup" : "recommendation"} response was not valid JSON.`);
      return res.status(502).json({
        error: isDrinkLookup
          ? "검색된 술 정보를 읽지 못했습니다. 다시 시도해 주세요."
          : "AI 추천 결과를 읽지 못했습니다. 다시 시도해 주세요."
      });
    }

    if (isDrinkLookup) {
      let drinkInfo;
      try {
        drinkInfo = validateDrinkInfo(parsed);
      } catch (error) {
        console.error("OpenAI drink information validation failed:", error);
        return res.status(502).json({ error: "검색된 술 정보를 확인하지 못했습니다. 다시 시도해 주세요." });
      }

      const sources = extractSources(response);
      if (drinkInfo && sources.length === 0) {
        return res.status(502).json({ error: "술 정보의 검색 출처를 확인하지 못했습니다. 다시 시도해 주세요." });
      }

      return res.status(200).json({
        drink: drinkInfo,
        sources,
        verificationToken: drinkInfo ? createDrinkVerificationToken(drinkInfo, drink) : null
      });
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
    console.error("AI search API failed:", error);
    return res.status(502).json({ error: "AI 추천 서버에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요." });
  } finally {
    clearTimeout(timeout);
  }
};
