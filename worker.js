const MAX_COMMENT_CHARS = 250;
const ALLOWED_GUTENBERG_HOSTS = new Set(["www.gutenberg.org", "gutenberg.org"]);
const ALLOWED_COVER_HOSTS = new Set([
  "covers.openlibrary.org",
  "archive.org",
  "www.gutenberg.org",
  "gutenberg.org"
]);

let metricsTableReady = false;
let commentsTableReady = false;
let seoTableReady = false;

// Lightweight per-isolate sliding-window rate limiter (zero D1 write cost)
const rateBuckets = new Map();

function checkRateLimit(key, limit, windowMs) {
  const now = Date.now();
  if (rateBuckets.size > 2000) {
    for (const [k, arr] of rateBuckets.entries()) {
      const fresh = arr.filter(t => now - t < windowMs);
      if (fresh.length) rateBuckets.set(k, fresh);
      else rateBuckets.delete(k);
    }
  }
  const existing = (rateBuckets.get(key) || []).filter(t => now - t < windowMs);
  if (existing.length >= limit) {
    rateBuckets.set(key, existing);
    return false;
  }
  existing.push(now);
  rateBuckets.set(key, existing);
  return true;
}

function getClientIp(request) {
  const cfIp = request.headers.get("CF-Connecting-IP");
  if (cfIp) return cfIp.trim();
  const xff = request.headers.get("X-Forwarded-For");
  if (xff) return xff.split(",")[0].trim();
  return "unknown";
}

// Accurate URL / spam-domain matcher (reduces false positives on normal prose)
function hasSpamLink(text) {
  const s = String(text || "");
  if (/(?:https?:\/\/|ftp:\/\/|\bwww\.)\S+/i.test(s)) return true;
  if (/(?:^|\s)[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.(?:com|net|org|in|xyz|io|me|ly|co|info|biz|ru|cn|tk|top|app|dev|site|online|shop|link|click|club)(?:\/[^\s]*)?(?=$|[\s,!?;:)"'])/.test(s)) {
    return true;
  }
  return false;
}

function isValidCoverUrl(urlStr) {
  const s = String(urlStr || "").trim();
  if (!s) return true;
  if (/^\/api\/cover\/[0-9]{1,12}$/.test(s)) return true;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:") return false;
    return ALLOWED_COVER_HOSTS.has(u.hostname.toLowerCase());
  } catch (_) {
    return false;
  }
}

const FEED_LANGS = {
  all:{ol:"",ia:""}, hi:{ol:"hin",ia:"(Hindi OR hin)"}, en:{ol:"eng",ia:"(English OR eng)"},
  ur:{ol:"urd",ia:"(Urdu OR urd)"}, sa:{ol:"san",ia:"(Sanskrit OR san)"}, bn:{ol:"ben",ia:"(Bengali OR ben)"},
  mr:{ol:"mar",ia:"(Marathi OR mar)"}, ta:{ol:"tam",ia:"(Tamil OR tam)"}, te:{ol:"tel",ia:"(Telugu OR tel)"},
  gu:{ol:"guj",ia:"(Gujarati OR guj)"}, kn:{ol:"kan",ia:"(Kannada OR kan)"}, ml:{ol:"mal",ia:"(Malayalam OR mal)"},
  pa:{ol:"pan",ia:"(Punjabi OR pan)"}, es:{ol:"spa",ia:"(Spanish OR spa)"}, fr:{ol:"fre",ia:"(French OR fre)"},
  de:{ol:"ger",ia:"(German OR ger)"}, ar:{ol:"ara",ia:"(Arabic OR ara)"}, fa:{ol:"per",ia:"(Persian OR per)"},
  ru:{ol:"rus",ia:"(Russian OR rus)"}, zh:{ol:"chi",ia:"(Chinese OR chi)"}, ja:{ol:"jpn",ia:"(Japanese OR jpn)"},
  pt:{ol:"por",ia:"(Portuguese OR por)"}, it:{ol:"ita",ia:"(Italian OR ita)"}, ko:{ol:"kor",ia:"(Korean OR kor)"},
  tr:{ol:"tur",ia:"(Turkish OR tur)"}, la:{ol:"lat",ia:"(Latin OR lat)"}, el:{ol:"gre",ia:"(Greek OR gre)"}
};

const FEED_COUNTRIES = {
  all:"", india:"India", usa:"United States", uk:"Britain", pakistan:"Pakistan", bangladesh:"Bangladesh",
  nepal:"Nepal", srilanka:"Sri Lanka", canada:"Canada", australia:"Australia", germany:"Germany",
  france:"France", spain:"Spain", italy:"Italy", russia:"Russia", japan:"Japan", china:"China",
  southkorea:"Korea", brazil:"Brazil", mexico:"Mexico", egypt:"Egypt", iran:"Iran", turkey:"Turkey",
  arab:"Arabia", southafrica:"South Africa", nigeria:"Nigeria", indonesia:"Indonesia",
  netherlands:"Netherlands", poland:"Poland", greece:"Greece", ireland:"Ireland"
};

const FEED_CATS = {
  all: { ol:"classic", ia:"" },
  literature: {
    ol:"literature",
    ia:"(title:(novel OR literature OR story OR stories OR fiction OR upanyas OR kahani) OR subject:(literature OR fiction OR novels))",
    inc:/(literatur\w*|novel\w*|fiction|story|stories|classic\w*|upanyas|kahani|katha|tale\w*|romance|mystery|thriller|उपन्यास|कहानी|साहित्य|कथा)/i,
    exc:/\b(calculus|algebra|anatomy|pharmacology|programming|javascript|python)\b/i
  },
  history: {
    ol:"history -subject:fiction",
    ia:"(title:(history OR historical OR civilization OR empire OR ancient OR war OR itihas OR itihasa) OR subject:(history OR \"ancient history\" OR \"indian history\")) AND -subject:(fiction OR poetry)",
    inc:/(histor\w*|ancie\w*|empire|civiliz\w*|chronicle|revolution|dynasty|freedom|independence|war\b|itihas\w*|इतिहास|साम्राज्य|सभ्यता|स्वतंत्रता)/i,
    exc:/\b(fiction|novel|poetry|poems|calculus|programming|anatomy)\b/i
  },
  philosophy: {
    ol:"philosophy -subject:fiction",
    ia:"(title:(philosophy OR gita OR upanishad OR vedanta OR yoga OR spirituality OR ethics OR darshan) OR subject:(philosophy OR religion OR spirituality OR vedanta))",
    inc:/(philosoph\w*|relig\w*|spirit\w*|gita|ved\w*|upanishad|buddh\w*|islam\w*|bible|quran|ethics|metaphysic\w*|logic|darshan|yoga|geeta|दर्शन|गीता|उपनिषद|वेद|योग|अध्यात्म)/i,
    exc:/\b(javascript|python|calculus|algebra|anatomy|pharmacology)\b/i
  },
  science: {
    ol:"science -subject:fiction",
    ia:"(title:(science OR biology OR botany OR zoology OR ecology OR astronomy OR evolution OR vigyan) OR subject:(science OR biology OR botany OR zoology OR astronomy)) AND -subject:(fiction OR religion)",
    inc:/(scien\w*|biolog\w*|ecolog\w*|botan\w*|zoolog\w*|astron\w*|evolut\w*|genetic\w*|darwin|nature|cosmos|planet|cell\b|vigyan|jiv|वनस्पति|जीव|विज्ञान|खगोल)/i,
    exc:/\b(science fiction|sci-fi|novel|poetry|vrat katha|tantra|mantra|islamic|quran|hadith)\b/i
  },
  ayurveda: {
    ol:"ayurveda",
    ia:"(title:(ayurveda OR ayurvedic OR charaka OR sushruta OR ashtanga OR astanga OR nighantu OR herbal OR unani) OR subject:(ayurveda OR \"indian medicine\" OR herbal OR unani))",
    inc:/(ayurved\w*|charak\w*|sushrut\w*|vagbhat\w*|ashtang\w*|astang\w*|hrday\w*|hriday\w*|nighantu|bhavaprakash\w*|madhav\w*|rasashastra|dravyaguna|panchakarma|herbal|unani|homeopath\w*|naturopath\w*|vanaspati|jadibuti|jadi.?buti|chikitsa|आयुर्वेद|चरक|सुश्रुत|अष्टांग|निघण्टु|हृदय|चिकित्सा|वनस्पति|यूनानी)/i,
    exc:/(stotram|rudrayamala|kunjika|kavach|chalisa|ravan[\s_]+samhita|tantra|mantra|indrajaal|islamic|quran|hadith|calculus|quantum|programming)/i
  },
  medical: {
    ol:"medicine -subject:fiction",
    ia:"(title:(medicine OR medical OR anatomy OR physiology OR pathology OR pharmacology OR surgery OR mbbs OR clinical OR nursing OR cardiology OR chikitsa) OR subject:(medicine OR medical OR anatomy OR pathology OR pharmacology OR surgery OR nursing)) AND -subject:(fiction OR magic OR occult OR astrology OR drawing)",
    inc:/(medic\w*|health\w*|anatom\w*|physiolog\w*|patholog\w*|pharmac\w*|surger\w*|surgical|clinic\w*|diseas\w*|mbbs|chaurasia|bdc\w*|doctor\w*|nurs\w*|cardiol\w*|neurol\w*|pediatr\w*|paediatr\w*|gynecol\w*|obstetric\w*|biochem\w*|microbiolog\w*|immunol\w*|hematol\w*|radiol\w*|orthop\w*|dermatol\w*|ophthalm\w*|psychiatr\w*|therap\w*|diagnos\w*|hospital\w*|chikitsa|swasthya|rog\b|चिकित्सा|स्वास्थ्य|रोग|शरीर)/i,
    exc:/(magic|occult|witchcraft|sorcery|talmud|cabala|astrolog|horoscope|palmistry|drawing course|artistic anatomy|nudes|dictionary|vocabulary|vrat[\s_]+katha|ravan[\s_]+samhita|indrajaal|islamic|quran|hadith|namaz|\bghost\b|vampire|jekyll|time machine|bell jar|\bnovel\b|\bfiction\b)/i
  },
  poetry: {
    ol:"poetry",
    ia:"(title:(poetry OR poems OR verse OR anthology OR shayari OR ghazal OR kavita OR kavya OR dohe OR geet) OR subject:(poetry OR poems OR shayari OR ghazal OR \"hindi poetry\" OR \"urdu poetry\")) AND -subject:(medicine OR ayurveda OR mathematics)",
    inc:/(poet\w*|poem\w*|verse\w*|sonnet\w*|kavita|kavya|kavi|shayari|shayeri|ghazal|sher\b|nazm|dohe|doha|geet|chaupai|rubaiyat|lyric\w*|ballad\w*|ode\b|haiku|antholog\w*|ramcharitmanas|gitanjali|कविता|काव्य|कवि|शायरी|ग़ज़ल|दोहे|गीत|छंद|रामचरितमानस)/i,
    exc:/(ayurved\w*|hrdayam|charak\w*|sushrut\w*|indrajaal|tantra|mantra|magic|medical|anatomy|islamic|quran|hadith|fiqh|masail|dictionary|calculus|algebra|physics|compendiums)/i
  },
  psychology: {
    ol:"psychology -subject:fiction",
    ia:"(title:(psychology OR mindset OR habits OR cognitive OR behavioral OR therapy OR manovigyan) OR subject:(psychology OR psychoanalysis OR \"self-help\")) AND -subject:(fiction OR poetry)",
    inc:/(psycholog\w*|mindset|self.?help|habit\w*|cognit\w*|behavior\w*|behaviour\w*|psychoanaly\w*|freud|jung|emotion\w*|mental|memory|thinking|manovigyan|मनोविज्ञान|मानसिक|आदत)/i,
    exc:/\b(fiction|novel|poetry|islamic|quran|hadith|calculus|anatomy)\b/i
  },
  tech: {
    ol:"technology -subject:fiction",
    ia:"(title:(computer OR programming OR software OR engineering OR python OR java OR javascript OR algorithm OR linux OR technology) OR subject:(\"computer science\" OR programming OR engineering OR technology)) AND -subject:(fiction OR religion)",
    inc:/(comput\w*|program\w*|software|engineer\w*|technolog\w*|algorithm\w*|coding|python|java\b|javascript|html|css|linux|database|network\w*|machine learning|artificial intelligence|cyber|electronics|digital|तकनीक|कंप्यूटर|प्रोग्रामिंग|अभियांत्रिकी)/i,
    exc:/\b(fiction|novel|poetry|islamic|quran|hadith|vrat katha|ayurveda)\b/i
  },
  physics_math: {
    ol:"mathematics -subject:fiction",
    ia:"(title:(physics OR mathematics OR maths OR algebra OR calculus OR geometry OR trigonometry OR chemistry OR quantum OR mechanics OR ganit) OR subject:(physics OR mathematics OR calculus OR algebra OR geometry OR chemistry)) AND -subject:(religion OR islamic OR tantra OR fiction)",
    inc:/(physic\w*|math\w*|algebra\w*|calcul\w*|geometr\w*|trigonometr\w*|chemist\w*|quantum|mechanic\w*|thermodynamic\w*|electromagnet\w*|optics|statist\w*|probabilit\w*|theorem|equation|differential|integral|matrix|matrices|vector|astrophys\w*|ganit|bhautiki|bhautik vigyan|bhautik shastra|rasayan|bijganit|trikonmiti|भौतिक|गणित|रसायन|बीजगणित|ज्यामिति|कलन)/i,
    exc:/\b(ravan samhita|vrat katha|ramcharitmanas|kathamrit|ashtadhyayi|bhashya|bhoogol|shafalta|islamic|quran|hadith|namaz|tantra|mantra|magic|indrajaal|poems|poetry|shayari)\b/i
  },
  biography: {
    ol:"biography",
    ia:"(title:(biography OR autobiography OR memoir OR \"life of\" OR jeevani OR atmakatha) OR subject:(biography OR autobiography OR memoirs))",
    inc:/(biograph\w*|autobiog\w*|memoir\w*|life of|letters of|diary|jeevani|jivani|atmakatha|charitra|जीवनी|आत्मकथा|संस्मरण)/i,
    exc:/\b(calculus|algebra|anatomy|pharmacology|programming|python|dictionary)\b/i
  },
  economics: {
    ol:"economics -subject:fiction",
    ia:"(title:(economics OR finance OR money OR wealth OR business OR investing OR accounting OR arthashastra) OR subject:(economics OR finance OR business OR commerce)) AND -subject:(fiction OR religion)",
    inc:/(econom\w*|financ\w*|business|trade|commerce|market\w*|money|wealth|invest\w*|account\w*|banking|capital\w*|tax\w*|arthashastra|vyapar|अर्थशास्त्र|व्यापार|वित्त|धन)/i,
    exc:/\b(fiction|novel|poetry|islamic|quran|hadith|vrat katha|anatomy)\b/i
  },
  law_politics: {
    ol:"politics -subject:fiction",
    ia:"(title:(law OR constitution OR politics OR political OR legal OR governance OR kanoon OR samvidhan) OR subject:(law OR politics OR \"constitutional law\" OR government)) AND -subject:(fiction)",
    inc:/(law\b|laws\b|legal|politic\w*|constitut\w*|govern\w*|parliament|democracy|rights|ipc\b|crpc\b|jurisprud\w*|kanoon|samvidhan|rajniti|कानून|संविधान|राजनीति|विधि)/i,
    exc:/\b(fiction|novel|poetry|physics|calculus|anatomy)\b/i
  },
  art: {
    ol:"art",
    ia:"(title:(art OR painting OR music OR architecture OR sculpture OR drawing OR sangeet OR kala) OR subject:(art OR music OR painting OR architecture OR drawing))",
    inc:/(art\b|arts\b|music\w*|paint\w*|architect\w*|sculpt\w*|drawing|sketch\w*|design|cinema|photograph\w*|sangeet|kala|ragas?|संगीत|कला|चित्रकला|वास्तुकला)/i,
    exc:/\b(calculus|quantum|pharmacology|pathology|quran|hadith)\b/i
  },
  children: {
    ol:"children",
    ia:"(title:(\"fairy tales\" OR fables OR \"children stories\" OR panchatantra OR \"akbar birbal\" OR \"bal kahani\") OR subject:(\"children's literature\" OR \"fairy tales\" OR fables OR \"juvenile fiction\"))",
    inc:/(child\w*|fairy|fable\w*|panchatantra|hitopadesha|akbar|birbal|tenali|bedtime|juvenile|nursery|bal\b|bachchon|बच्चों|बाल|पंचतंत्र|परी|कहानियाँ)/i,
    exc:/\b(pathology|surgery|pharmacology|calculus|quantum|quran|hadith|tantra)\b/i
  }
};

const LANG_MATCH_RULES = {
  hi: { codes: ["hi","hin","hindi"], script: /[\u0900-\u097F]/ },
  en: { codes: ["en","eng","english"] },
  ur: { codes: ["ur","urd","urdu"], script: /[\u0600-\u06FF]/ },
  sa: { codes: ["sa","san","sanskrit"], script: /[\u0900-\u097F]/ },
  bn: { codes: ["bn","ben","bengali","bangla"], script: /[\u0980-\u09FF]/ },
  mr: { codes: ["mr","mar","marathi"], script: /[\u0900-\u097F]/ },
  ta: { codes: ["ta","tam","tamil"], script: /[\u0B80-\u0BFF]/ },
  te: { codes: ["te","tel","telugu"], script: /[\u0C00-\u0C7F]/ },
  gu: { codes: ["gu","guj","gujarati"], script: /[\u0A80-\u0AFF]/ },
  kn: { codes: ["kn","kan","kannada"], script: /[\u0C80-\u0CFF]/ },
  ml: { codes: ["ml","mal","malayalam"], script: /[\u0D00-\u0D7F]/ },
  pa: { codes: ["pa","pan","punjabi"], script: /[\u0A00-\u0A7F]/ },
  es: { codes: ["es","spa","spanish"] },
  fr: { codes: ["fr","fre","fra","french"] },
  de: { codes: ["de","ger","deu","german"] },
  ar: { codes: ["ar","ara","arabic"], script: /[\u0600-\u06FF]/ },
  fa: { codes: ["fa","per","fas","persian","farsi"], script: /[\u0600-\u06FF]/ },
  ru: { codes: ["ru","rus","russian"], script: /[\u0400-\u04FF]/ },
  zh: { codes: ["zh","chi","zho","chinese"], script: /[\u4E00-\u9FFF]/ },
  ja: { codes: ["ja","jpn","japanese"], script: /[\u3040-\u30FF\u4E00-\u9FFF]/ },
  pt: { codes: ["pt","por","portuguese"] },
  it: { codes: ["it","ita","italian"] },
  ko: { codes: ["ko","kor","korean"], script: /[\uAC00-\uD7AF]/ },
  tr: { codes: ["tr","tur","turkish"] },
  la: { codes: ["la","lat","latin"] },
  el: { codes: ["el","gre","ell","greek"], script: /[\u0370-\u03FF]/ }
};

const EN_CLASSIC_OR_TEXTBOOK_RE = /\b(pride and prejudice|sense and sensibility|moby.?dick|sherlock holmes|alice'?s adventures|frankenstein|english\s+(?:class|reader|grammar|textbook|workbook|primer)|ncert\s+english|cbse\s+english|class\s*(?:1|i|2|ii|3|iii|4|iv|5|v)\s+english)\b/i;

function isSpamOrNonBookWorker(iaId, title, subj = "") {
  const id = String(iaId || "").trim();
  const t = String(title || "").trim();
  if (!id || id.length < 3 || t.length < 2) return true;
  if (/^(?:tv|policy|test|demo|tmp|temp|misc|file|docs?|data|index|readme|\d{1,5})$/i.test(id)) return true;
  if (/^(?:tv|policy|untitled|test|index|readme|0+)$/i.test(t)) return true;
  const idLow = id.toLowerCase();
  const tLow = t.toLowerCase();
  if (/(?:mame\d|romcollection|popularbradownloadmore|downloadmore|notsnd-bra|newrtbra|simpsons-lat|popularbra)/.test(idLow + " " + tLow)) return true;
  const hay = t + " " + String(subj || "");
  if (/\b(rom collection|mame\s*\d|tv\s*dump|full\s*episodes?|s\d{2}e\d{2}|keygen|warez|crack(?:ed)?\s*software|firmware\s*dump|apk\s*download|gameplay|radio\s*broadcast|news\s*clips?|commercials?\s*compilation|catalog\s*of\s*copyright\s*entries)\b/i.test(hay)) return true;
  return false;
}

function matchesLanguageWorker(title, langs, langKey) {
  if (!langKey || langKey === "all") return true;
  const rule = LANG_MATCH_RULES[langKey];
  if (!rule) return true;
  const t = String(title || "");
  const normLangs = Array.isArray(langs) ? langs.map(x => String(x || "").trim().toLowerCase()).filter(Boolean) : [];
  const hasCode = normLangs.some(l => rule.codes.some(c => l === c || (c.length >= 4 && l.includes(c))));
  const hasScript = rule.script ? rule.script.test(t) : false;
  const isIndicOrNonLatin = Boolean(rule.script) && langKey !== "en";
  if (isIndicOrNonLatin && !hasScript) {
    // Reject obvious English-only classics/textbooks in regional language feeds
    if (EN_CLASSIC_OR_TEXTBOOK_RE.test(t)) return false;
    const hasEngTag = normLangs.some(l => l === "en" || l === "eng" || l.includes("english"));
    if (hasEngTag && !hasCode) return false;
  }
  if (hasScript || hasCode) return true;
  // If metadata has no language tags at all, allow only for non-English queries if not English-classic mismatch
  if (!normLangs.length) return !isIndicOrNonLatin;
  return false;
}

function matchesCategoryWorker(title, subj, catKey) {
  if (!catKey || catKey === "all") return true;
  const cfg = FEED_CATS[catKey];
  if (!cfg || !cfg.inc) return true;
  const t = String(title || "");
  const hay = (t + " " + String(subj || "")).trim();
  if (cfg.exc && cfg.exc.test(hay) && !cfg.inc.test(t)) return false;
  // Prevent dictionaries from being tagged as Art/Science/Psychology/History via incidental subjects
  if (["art","science","psychology","history","medical"].includes(catKey) && /\b(dictionary|lexicon|glossary|thesaurus|encyclop[ae]dia)\b/i.test(t) && !cfg.inc.test(t)) {
    return false;
  }
  return cfg.inc.test(hay);
}

function detectCategoryFromTextWorker(text) {
  const t = String(text || "").toLowerCase();
  if (/\b(ayurved\w*|herbal|unani|siddha|charak\w*|sushrut\w*|ashtang\w*|astang\w*|nighantu)\b|आयुर्वेद|चरक|सुश्रुत/.test(t)) return "ayurveda";
  if (/\b(medic\w*|health\w*|anatom\w*|patholog\w*|clinic\w*|pharmac\w*|surger\w*|diseas\w*|mbbs|chikitsa)\b|चिकित्सा/.test(t)) return "medical";
  if (/\b(physic\w*|math\w*|algebra\w*|calcul\w*|geometr\w*|trigonometr\w*|chemist\w*|ganit|bhautik\w*)\b|भौतिक|गणित/.test(t)) return "physics_math";
  if (/\b(comput\w*|program\w*|software|engineer\w*|technolog\w*|python|javascript|algorith\w*)\b|कंप्यूटर/.test(t)) return "tech";
  if (/\b(biolog\w*|ecolog\w*|astron\w*|botan\w*|zoolog\w*|darwin|evolut\w*|vigyan|science)\b|विज्ञान/.test(t)) return "science";
  if (/\b(poet\w*|poem\w*|shayari|ghazal|kavita|kavya|dohe|verse\w*|sonnet\w*)\b|कविता|काव्य|शायरी/.test(t)) return "poetry";
  if (/\b(fairy\s*tales?|fables?|panchatantra|children'?s\s*(?:stories|literature|fiction)|juvenile\s*fiction|nursery)\b|पंचतंत्र/.test(t)) return "children";
  if (/\b(philosoph\w*|relig\w*|spirit\w*|gita|vedas?|vedanta|upanishad|buddh\w*|islam\w*|bible|quran|darshan|ethics)\b|दर्शन|गीता/.test(t)) return "philosophy";
  if (/\b(psycholog\w*|mindset|self[- ]help|habit\w*|manovigyan|psychoanaly\w*|cognitive)\b|मनोविज्ञान/.test(t)) return "psychology";
  if (/\b(laws?|legal|politic\w*|constitut\w*|govern\w*|kanoon|samvidhan)\b|कानून|संविधान/.test(t)) return "law_politics";
  if (/\b(econom\w*|financ\w*|business|trade|commerce|money|wealth|investing|arthashastra)\b|अर्थशास्त्र/.test(t)) return "economics";
  if (/\b(biograph\w*|memoir\w*|autobiog\w*|jeevani|atmakatha)\b|जीवनी/.test(t)) return "biography";
  if (/\b(histor\w*|empire|chronicle|civiliz\w*|revolution|dynasty|itihas\w*|world\s*war|ancient\s*history)\b|इतिहास/.test(t)) return "history";
  if (/\b(art|arts|music\w*|paint\w*|architect\w*|sculpt\w*|drawing|sangeet)\b|कला|संगीत/.test(t)) return "art";
  return "";
}

function detectCategoryWorker(titleOrText = "", subj = "") {
  const title = String(titleOrText || "");
  const s = String(subj || "");
  const combined = (title + " " + s).toLowerCase();
  // Reference works stay in literature rather than incidental tags (e.g., Chambers's Dictionary -> Art)
  if (/\b(dictionary|lexicon|glossary|thesaurus|encyclop[ae]dia)\b/i.test(title)) return "literature";
  // Primary title match wins over incidental subjects
  const fromTitle = detectCategoryFromTextWorker(title);
  if (fromTitle) return fromTitle;
  // Primary fiction/story genres win over incidental historical/psychological subjects (e.g., Moby-Dick, Sense & Sensibility, Premchand stories)
  if (/\b(short\s+stories|fiction|novels?|romance|mystery|thriller|upanyas|kahani|tales?)\b|उपन्यास|कहानी/.test(combined)) {
    if (/\b(fairy\s*tales?|fables?|panchatantra|children'?s|juvenile\s*fiction)\b|पंचतंत्र/.test(combined)) return "children";
    if (!/\b(science\s+fiction|non[- ]?fiction)\b/.test(combined)) return "literature";
    return "literature";
  }
  const fromSubj = detectCategoryFromTextWorker(s);
  return fromSubj || "literature";
}

function cleanTitleCoreWorker(t) {
  return String(t || "").split(/[:(\[;]/)[0].toLowerCase().replace(/^(the|a|an)\s+/i, "").replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
}
function authorLastWorker(a) {
  const c = String(a || "").toLowerCase().replace(/[^\p{L}\s]/gu, " ").trim();
  if (!c || c === "unknown author" || c === "archive contributor") return "";
  const w = c.split(/\s+/).filter(Boolean);
  return w[w.length - 1] || "";
}
function scoreIaIdWorker(iaId) {
  const l = String(iaId || "").toLowerCase();
  if (!l) return 0;
  let s = 50;
  if (/librivox|audiobook|_audio|audio_|mp3|spokenword/.test(l)) s -= 65;
  if (/corrupt|damaged|incomplete|sample|preview|restricted|lending/.test(l)) s -= 40;
  if (/gutenberg|wellcome|biodiversity|nlm|pubmed|pubdomain|archive/.test(l)) s += 18;
  if (l.length >= 6 && l.length <= 45) s += 8;
  return s;
}
async function fetchJsonTimed(urlStr, ms = 2600) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    const res = await fetch(urlStr, {
      signal: controller.signal,
      headers: { "User-Agent": "OpenBookFeed/3.0 (Open Access Digital Library)" }
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Curated public-domain starter shelf so /sitemap.xml & /book/:slug never cold-start empty
const STARTER_SEO_BOOKS = [
  {
    slug: "bhagavad-gita-song-celestial-2388",
    canonical_id: "gutenberg:2388",
    title: "The Song Celestial; Or, Bhagavad-Gita",
    author: "Edwin Arnold",
    ia_id: null,
    g_id: 2388,
    cover_url: "https://www.gutenberg.org/cache/epub/2388/pg2388.cover.medium.jpg",
    preferred_source: "gutenberg",
    updated_at: "2026-12-01"
  },
  {
    slug: "gitanjali-rabindranath-tagore-7164",
    canonical_id: "gutenberg:7164",
    title: "Gitanjali",
    author: "Rabindranath Tagore",
    ia_id: null,
    g_id: 7164,
    cover_url: "https://www.gutenberg.org/cache/epub/7164/pg7164.cover.medium.jpg",
    preferred_source: "gutenberg",
    updated_at: "2026-12-01"
  },
  {
    slug: "on-the-origin-of-species-2009",
    canonical_id: "gutenberg:2009",
    title: "On the Origin of Species",
    author: "Charles Darwin",
    ia_id: null,
    g_id: 2009,
    cover_url: "https://www.gutenberg.org/cache/epub/2009/pg2009.cover.medium.jpg",
    preferred_source: "gutenberg",
    updated_at: "2026-12-01"
  },
  {
    slug: "pride-and-prejudice-1342",
    canonical_id: "gutenberg:1342",
    title: "Pride and Prejudice",
    author: "Jane Austen",
    ia_id: null,
    g_id: 1342,
    cover_url: "https://www.gutenberg.org/cache/epub/1342/pg1342.cover.medium.jpg",
    preferred_source: "gutenberg",
    updated_at: "2026-12-01"
  },
  {
    slug: "frankenstein-mary-shelley-84",
    canonical_id: "gutenberg:84",
    title: "Frankenstein; Or, The Modern Prometheus",
    author: "Mary Wollstonecraft Shelley",
    ia_id: null,
    g_id: 84,
    cover_url: "https://www.gutenberg.org/cache/epub/84/pg84.cover.medium.jpg",
    preferred_source: "gutenberg",
    updated_at: "2026-12-01"
  },
  {
    slug: "adventures-of-sherlock-holmes-1661",
    canonical_id: "gutenberg:1661",
    title: "The Adventures of Sherlock Holmes",
    author: "Arthur Conan Doyle",
    ia_id: null,
    g_id: 1661,
    cover_url: "https://www.gutenberg.org/cache/epub/1661/pg1661.cover.medium.jpg",
    preferred_source: "gutenberg",
    updated_at: "2026-12-01"
  },
  {
    slug: "alices-adventures-in-wonderland-11",
    canonical_id: "gutenberg:11",
    title: "Alice's Adventures in Wonderland",
    author: "Lewis Carroll",
    ia_id: null,
    g_id: 11,
    cover_url: "https://www.gutenberg.org/cache/epub/11/pg11.cover.medium.jpg",
    preferred_source: "gutenberg",
    updated_at: "2026-12-01"
  },
  {
    slug: "moby-dick-herman-melville-2701",
    canonical_id: "gutenberg:2701",
    title: "Moby-Dick; Or, The Whale",
    author: "Herman Melville",
    ia_id: null,
    g_id: 2701,
    cover_url: "https://www.gutenberg.org/cache/epub/2701/pg2701.cover.medium.jpg",
    preferred_source: "gutenberg",
    updated_at: "2026-12-01"
  }
];

const STARTER_BY_SLUG = new Map(STARTER_SEO_BOOKS.map(b => [b.slug, b]));

async function ensureMetricsTable(env) {
  if (metricsTableReady) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS book_metrics (book_hash TEXT PRIMARY KEY, likes INTEGER DEFAULT 0, dislikes INTEGER DEFAULT 0, reads INTEGER DEFAULT 0, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)"
  ).run();
  metricsTableReady = true;
}

async function ensureCommentsTable(env) {
  if (commentsTableReady) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS book_comments (id INTEGER PRIMARY KEY AUTOINCREMENT, book_hash TEXT NOT NULL, comment_text TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP)"
  ).run();
  await env.DB.prepare(
    "CREATE INDEX IF NOT EXISTS idx_comments_hash ON book_comments(book_hash, id DESC)"
  ).run();
  commentsTableReady = true;
}

async function ensureSeoTable(env) {
  if (seoTableReady) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS seo_books (slug TEXT PRIMARY KEY, canonical_id TEXT NOT NULL, title TEXT NOT NULL, author TEXT, ia_id TEXT, g_id INTEGER, cover_url TEXT, preferred_source TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)"
  ).run();
  seoTableReady = true;
}

async function makeBookHash(canonicalId) {
  const clean = String(canonicalId || "").trim().toLowerCase();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(clean));
  return Array.from(new Uint8Array(digest))
    .slice(0, 12)
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

function makeSlug(title, fallbackId) {
  const base = String(title || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .slice(0, 56);
  const suffix = String(fallbackId || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(-8);
  return (base || "open-book") + (suffix ? "-" + suffix : "");
}

function slugToReadableTitle(slug) {
  return String(slug || "")
    .replace(/-(?=[^-]*\d)[a-z0-9]{4,10}$/i, "")
    .replace(/-/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function securityHeaders(extra = {}, isHtml = false) {
  const base = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin"
  };
  if (isHtml) {
    base["X-Frame-Options"] = "SAMEORIGIN";
    base["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()";
  }
  return Object.assign(base, extra);
}

function jsonResponse(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: securityHeaders(
      Object.assign({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }, extra),
      false
    )
  });
}

function escapeHtmlBasic(str) {
  return String(str || "").replace(/[&<>"']/g, ch => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  }[ch]));
}

function escapeXml(str) {
  return String(str || "").replace(/[&<>"']/g, ch => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&apos;"
  }[ch]));
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function sanitizeGutenbergHtml(rawHtml) {
  return String(rawHtml || "")
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, "")
    .replace(/<iframe\b[^<]*(?:(?!<\/iframe>)<[^<]*)*<\/iframe>/gi, "")
    .replace(/<object\b[^<]*(?:(?!<\/object>)<[^<]*)*<\/object>/gi, "")
    .replace(/<embed\b[^>]*>/gi, "")
    .replace(/<applet\b[^<]*(?:(?!<\/applet>)<[^<]*)*<\/applet>/gi, "")
    .replace(/<form\b[^<]*(?:(?!<\/form>)<[^<]*)*<\/form>/gi, "")
    .replace(/<meta\b[^>]*http-equiv\s*=\s*(?:"refresh"|'refresh'|refresh)[^>]*>/gi, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/(?:javascript|vbscript)\s*:/gi, "blocked:");
}

function buildReaderCss(initialTheme) {
  const safeTheme = ["dark", "sepia", "light"].includes(initialTheme) ? initialTheme : "dark";
  return `<style id="ob-reader-theme">
:root { --ob-bg: #0f1218; --ob-fg: #ebe6dc; --ob-heading: #faf6ef; --ob-link: #eab054; --ob-rule: #2a303d; --ob-fs: 18px; --ob-sb-track: #0f1218; --ob-sb-thumb: #3b4252; --ob-sb-hover: #525c72; color-scheme: dark; }
html[data-ob-theme="sepia"], html[data-ob-theme="sepia"] body { --ob-bg: #f6efe2; --ob-fg: #3b2f22; --ob-heading: #231a12; --ob-link: #9a520c; --ob-rule: #d9cbb6; --ob-sb-track: #f6efe2; --ob-sb-thumb: #c8b89f; --ob-sb-hover: #b39f82; color-scheme: light; }
html[data-ob-theme="light"], html[data-ob-theme="light"] body { --ob-bg: #fcfbf8; --ob-fg: #1d2129; --ob-heading: #0e1116; --ob-link: #b45309; --ob-rule: #e2dfd8; --ob-sb-track: #fcfbf8; --ob-sb-thumb: #cbc6bc; --ob-sb-hover: #b0aaa0; color-scheme: light; }
html {
  scrollbar-color: var(--ob-sb-thumb) var(--ob-sb-track);
  scrollbar-width: thin;
}
::-webkit-scrollbar { width: 10px; height: 10px; }
::-webkit-scrollbar-track { background: var(--ob-sb-track); }
::-webkit-scrollbar-thumb { background: var(--ob-sb-thumb); border-radius: 999px; border: 2px solid var(--ob-sb-track); }
::-webkit-scrollbar-thumb:hover { background: var(--ob-sb-hover); }
html, body {
  background: var(--ob-bg) !important;
  color: var(--ob-fg) !important;
  font-family: Georgia, "Times New Roman", "Noto Serif", serif !important;
  font-size: var(--ob-fs) !important;
  line-height: 1.8 !important;
  max-width: 760px !important;
  margin: 0 auto !important;
  padding: 28px 22px 72px !important;
  transition: none !important;
}
body * { color: inherit !important; background-color: transparent !important; border-color: var(--ob-rule) !important; transition: none !important; }
a { color: var(--ob-link) !important; text-decoration: underline; text-underline-offset: 2px; }
img { max-width: 100% !important; height: auto !important; border-radius: 6px; margin: 12px auto; display: block; }
pre { white-space: pre-wrap !important; word-wrap: break-word !important; font-family: Georgia, "Times New Roman", serif !important; font-size: calc(var(--ob-fs) - 1px) !important; line-height: 1.75 !important; }
h1, h2, h3, h4, h5 { color: var(--ob-heading) !important; line-height: 1.3 !important; margin: 1.4em 0 0.6em !important; }
p { margin: 0 0 1em !important; text-align: left; }
hr { border: none !important; border-top: 1px solid var(--ob-rule) !important; margin: 28px 0 !important; }
</style><!--OB_THEME:${safeTheme}-->`;
}

function normalizeVoteValue(val) {
  if (val === "like" || val === "dislike") return val;
  if (val === null || val === undefined || val === "") return null;
  return undefined;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = url.origin;
    const isReadMethod = request.method === "GET" || request.method === "HEAD";

    // 0A. Health Check
    if (url.pathname === "/api/health" && isReadMethod) {
      return jsonResponse({ ok: true, service: "open-book-library", version: "3.0" });
    }

    // 0B. Robots.txt (GET & HEAD)
    if (url.pathname === "/robots.txt" && isReadMethod) {
      const txt = "User-agent: *\nAllow: /\nSitemap: " + origin + "/sitemap.xml\n";
      return new Response(request.method === "HEAD" ? null : txt, {
        status: 200,
        headers: securityHeaders({
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "public, max-age=3600"
        })
      });
    }

    // 0C. Dynamic Sitemap.xml with Edge Cache + Starter Shelf fallback (GET & HEAD)
    if (url.pathname === "/sitemap.xml" && isReadMethod) {
      const cache = caches.default;
      const cacheKey = new Request(origin + "/sitemap.xml", { method: "GET" });
      if (request.method === "GET") {
        const cached = await cache.match(cacheKey);
        if (cached) return cached;
      }

      let dbRows = [];
      try {
        await ensureSeoTable(env);
        const res = await env.DB.prepare(
          "SELECT slug, updated_at FROM seo_books ORDER BY updated_at DESC LIMIT 1000"
        ).all();
        dbRows = res.results || [];
      } catch (_) {}

      const seenSlugs = new Set();
      const urls = [
        "<url><loc>" + escapeXml(origin + "/") + "</loc><changefreq>daily</changefreq><priority>1.0</priority></url>"
      ];

      const pushEntry = (slug, updatedAt) => {
        const cleanSlug = String(slug || "").trim();
        if (!cleanSlug || seenSlugs.has(cleanSlug)) return;
        seenSlugs.add(cleanSlug);
        const lastmod = updatedAt ? String(updatedAt).slice(0, 10) : "";
        urls.push(
          "<url><loc>" + escapeXml(origin + "/book/" + encodeURIComponent(cleanSlug)) + "</loc>" +
          (lastmod ? "<lastmod>" + escapeXml(lastmod) + "</lastmod>" : "") +
          "<changefreq>weekly</changefreq><priority>0.8</priority></url>"
        );
      };

      for (const r of dbRows) pushEntry(r.slug, r.updated_at);
      for (const s of STARTER_SEO_BOOKS) pushEntry(s.slug, s.updated_at);

      const xml =
        '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
        urls.join("\n") +
        "\n</urlset>";

      const response = new Response(request.method === "HEAD" ? null : xml, {
        status: 200,
        headers: securityHeaders({
          "Content-Type": "application/xml; charset=utf-8",
          "Cache-Control": "public, max-age=1800, s-maxage=3600"
        })
      });
      if (request.method === "GET") ctx.waitUntil(cache.put(cacheKey, response.clone()));
      return response;
    }

    // 0D. Dedicated Share & SEO Book Route (/book/:slug)
    if (url.pathname.startsWith("/book/") && request.method === "GET") {
      const slug = decodeURIComponent(url.pathname.replace(/^\/book\//, "").replace(/\/+$/, ""));
      const userCountry = String((request.cf && request.cf.country) || "").toUpperCase();
      const rawCoverParam = String(url.searchParams.get("c") || "").trim().slice(0, 300);

      const bookMeta = {
        slug,
        id: String(url.searchParams.get("id") || "").slice(0, 160),
        title: String(url.searchParams.get("t") || "").slice(0, 200),
        author: String(url.searchParams.get("a") || "").slice(0, 120),
        iaId: String(url.searchParams.get("ia") || "").slice(0, 140),
        gId: Number(url.searchParams.get("g") || 0) || null,
        src: url.searchParams.get("src") === "gutenberg" ? "gutenberg" : (url.searchParams.get("src") === "archive" ? "archive" : ""),
        coverUrl: isValidCoverUrl(rawCoverParam) ? rawCoverParam : ""
      };

      if (slug) {
        let row = null;
        try {
          await ensureSeoTable(env);
          row = await env.DB.prepare(
            "SELECT slug, canonical_id, title, author, ia_id, g_id, cover_url, preferred_source FROM seo_books WHERE slug = ?"
          ).bind(slug).first();
        } catch (_) {}

        if (!row && STARTER_BY_SLUG.has(slug)) row = STARTER_BY_SLUG.get(slug);

        if (row) {
          bookMeta.id = bookMeta.id || row.canonical_id || "";
          bookMeta.title = bookMeta.title || row.title || "";
          bookMeta.author = bookMeta.author || row.author || "";
          bookMeta.iaId = bookMeta.iaId || row.ia_id || "";
          bookMeta.gId = bookMeta.gId || (row.g_id ? Number(row.g_id) : null);
          bookMeta.coverUrl = bookMeta.coverUrl || (isValidCoverUrl(row.cover_url) ? row.cover_url : "");
          bookMeta.src = bookMeta.src || row.preferred_source || "";
        }
      }

      const displayTitle = bookMeta.title || slugToReadableTitle(slug);
      try {
        const assetRes = await env.ASSETS.fetch(new Request(new URL("/", request.url)));
        let html = await assetRes.text();
        const pageTitle = displayTitle
          ? displayTitle + (bookMeta.author ? " by " + bookMeta.author : "") + " — Read Free | OpenBook Feed"
          : "Read Free Book — OpenBook Feed";
        const desc = displayTitle
          ? "Read and download " + displayTitle + (bookMeta.author ? " by " + bookMeta.author : "") + " free online on OpenBook Feed."
          : "Read and download free open-access books online on OpenBook Feed.";
        const canonicalUrl = origin + "/book/" + encodeURIComponent(slug);
        const ogImg = bookMeta.coverUrl && /^https:\/\//i.test(bookMeta.coverUrl)
          ? bookMeta.coverUrl
          : (bookMeta.coverUrl && bookMeta.coverUrl.startsWith("/") ? origin + bookMeta.coverUrl : "");

        const ldJson = {
          "@context": "https://schema.org",
          "@type": "Book",
          name: displayTitle || "Open Access Book",
          author: bookMeta.author ? { "@type": "Person", name: bookMeta.author } : undefined,
          url: canonicalUrl,
          image: ogImg || undefined,
          isAccessibleForFree: true
        };

        const seoInject =
          '<meta name="description" content="' + escapeHtmlBasic(desc) + '" />' +
          '<link rel="canonical" href="' + escapeHtmlBasic(canonicalUrl) + '" />' +
          '<meta property="og:type" content="book" />' +
          '<meta property="og:title" content="' + escapeHtmlBasic(pageTitle) + '" />' +
          '<meta property="og:description" content="' + escapeHtmlBasic(desc) + '" />' +
          '<meta property="og:url" content="' + escapeHtmlBasic(canonicalUrl) + '" />' +
          (ogImg ? '<meta property="og:image" content="' + escapeHtmlBasic(ogImg) + '" />' : "") +
          '<meta name="twitter:card" content="' + (ogImg ? "summary_large_image" : "summary") + '" />' +
          '<meta name="twitter:title" content="' + escapeHtmlBasic(pageTitle) + '" />' +
          '<meta name="twitter:description" content="' + escapeHtmlBasic(desc) + '" />' +
          (ogImg ? '<meta name="twitter:image" content="' + escapeHtmlBasic(ogImg) + '" />' : "") +
          '<script type="application/ld+json">' + safeJsonForScript(ldJson) + "</script>" +
          "<script>window.__USER_COUNTRY__=" + safeJsonForScript(userCountry) +
          ";window.__DIRECT_BOOK__=" + safeJsonForScript(bookMeta) + ";</script>";

        html = html
          .replace(/<title>[\s\S]*?<\/title>/i, "<title>" + escapeHtmlBasic(pageTitle) + "</title>")
          .replace(/<meta\s+name=["']description["'][^>]*>/gi, "")
          .replace(/<meta\s+name=["']twitter:(?:card|title|description|image)["'][^>]*>/gi, "")
          .replace(/<meta\s+property=["']og:(?:title|description|type|url|image)["'][^>]*>/gi, "")
          .replace(/<link\s+rel=["']canonical["'][^>]*>/gi, "")
          .replace("</head>", seoInject + "\n</head>");

        return new Response(html, {
          status: 200,
          headers: securityHeaders({
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "private, max-age=300",
            "Vary": "CF-IPCountry"
          }, true)
        });
      } catch (_) {
        return env.ASSETS.fetch(new Request(new URL("/", request.url)));
      }
    }

    // 0E. Edge-Cached Open Library Cover Proxy
    if (url.pathname.startsWith("/api/cover/") && request.method === "GET") {
      const coverId = url.pathname.replace("/api/cover/", "").replace(/[^0-9]/g, "");
      if (!coverId || coverId.length > 12) {
        return new Response("Not found", { status: 404, headers: securityHeaders({ "Cache-Control": "public, max-age=600" }) });
      }
      const cache = caches.default;
      const cacheKey = new Request(origin + "/api/cover/" + coverId, { method: "GET" });
      const cached = await cache.match(cacheKey);
      if (cached) return cached;

      try {
        const upstream = await fetch("https://covers.openlibrary.org/b/id/" + coverId + "-M.jpg?default=false", {
          redirect: "follow",
          cf: { cacheEverything: true, cacheTtl: 604800 }
        });
        const imgType = (upstream.headers.get("Content-Type") || "").toLowerCase();
        if (!upstream.ok || !imgType.startsWith("image/")) {
          const notFoundRes = new Response("Not found", {
            status: 404,
            headers: securityHeaders({ "Cache-Control": "public, max-age=3600, s-maxage=3600" })
          });
          ctx.waitUntil(cache.put(cacheKey, notFoundRes.clone()));
          return notFoundRes;
        }

        const response = new Response(upstream.body, {
          status: 200,
          headers: securityHeaders({
            "Content-Type": imgType,
            "Cache-Control": "public, max-age=604800, immutable"
          })
        });
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
        return response;
      } catch (_) {
        return new Response("Cover unavailable", { status: 502, headers: securityHeaders({ "Cache-Control": "no-store" }) });
      }
    }

    // 0E-1. Edge-Cached Category & Browse Feed (/api/feed) — 30m Cloudflare Edge Cache, 0 D1 cost
    if (url.pathname === "/api/feed" && request.method === "GET") {
      const cat = FEED_CATS[url.searchParams.get("cat")] ? url.searchParams.get("cat") : "all";
      const lang = FEED_LANGS[url.searchParams.get("lang")] ? url.searchParams.get("lang") : "all";
      const ctry = FEED_COUNTRIES[url.searchParams.get("ctry")] !== undefined ? url.searchParams.get("ctry") : "all";
      const page = Math.min(3, Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1));
      const hi = (url.searchParams.get("hi") === "1" && lang === "all" && (ctry === "all" || ctry === "india")) ? "1" : "0";

      const canonicalFeedUrl = origin + "/api/feed?cat=" + cat + "&lang=" + lang + "&ctry=" + ctry + "&page=" + page + "&hi=" + hi;
      const cache = caches.default;
      const cacheKey = new Request(canonicalFeedUrl, { method: "GET" });
      const cached = await cache.match(cacheKey);
      if (cached) return cached;

      const langObj = FEED_LANGS[lang];
      const ctryQ = FEED_COUNTRIES[ctry];
      const catObj = FEED_CATS[cat];
      const olTopics = ["classic", "literature", "science", "history"];
      const olTopic = cat === "all" ? olTopics[(page - 1) % olTopics.length] : catObj.ol;

      const iaClauses = ["mediatype:texts"];
      if (cat !== "all" && catObj.ia) iaClauses.push(catObj.ia);
      if (langObj.ia) iaClauses.push("language:" + langObj.ia);
      if (ctryQ) iaClauses.push('("' + ctryQ + '")');

      const iaUrl = "https://archive.org/advancedsearch.php?q=" + encodeURIComponent(iaClauses.join(" AND ")) +
        "&fl[]=identifier&fl[]=title&fl[]=creator&fl[]=subject&fl[]=language&fl[]=downloads&fl[]=year" +
        "&sort[]=downloads+desc&rows=28&page=" + page + "&output=json";

      const olParts = ["subject:" + olTopic];
      if (lang === "all" && ctry === "all" && cat === "all") olParts.push("ebook_access:public");
      if (langObj.ol) olParts.push("language:" + langObj.ol);
      if (ctryQ) olParts.push(ctryQ);
      const olUrl = "https://openlibrary.org/search.json?limit=14&offset=" + ((page - 1) * 14) +
        "&fields=key,title,author_name,cover_i,ia,subject,language,first_publish_year,ebook_access,public_scan_b&q=" +
        encodeURIComponent(olParts.join(" "));

      const hiClauses = ["mediatype:texts", "language:(Hindi OR hin)"];
      if (cat !== "all" && catObj.ia) hiClauses.push(catObj.ia);
      if (ctryQ && ctry !== "india") hiClauses.push('("' + ctryQ + '")');
      const hiUrl = "https://archive.org/advancedsearch.php?q=" + encodeURIComponent(hiClauses.join(" AND ")) +
        "&fl[]=identifier&fl[]=title&fl[]=creator&fl[]=subject&fl[]=language&fl[]=downloads&fl[]=year" +
        "&sort[]=downloads+desc&rows=12&page=" + page + "&output=json";

      const fetchGut = (cat === "all" && lang === "all" && ctry === "all");
      const [iaData, hiData, olData, gData] = await Promise.all([
        fetchJsonTimed(iaUrl, 2800),
        hi === "1" ? fetchJsonTimed(hiUrl, 2500) : Promise.resolve(null),
        fetchJsonTimed(olUrl, 2400),
        fetchGut ? fetchJsonTimed("https://gutendex.com/books/?page=" + page, 1800) : Promise.resolve(null)
      ]);

      const merged = new Map();
      const langFallback = new Map();
      const pushToMap = (targetMap, b, bonus = 0) => {
        if (!b || !b.title || !b.mergeKey) return;
        const ex = targetMap.get(b.mergeKey);
        if (ex) {
          if (b.sources.archive) {
            if (!ex.sources.archive) ex.sources.archive = b.sources.archive;
            else {
              const ids = [...new Set([...ex.sources.archive.iaIds, ...b.sources.archive.iaIds])]
                .sort((a, x) => scoreIaIdWorker(x) - scoreIaIdWorker(a));
              ex.sources.archive.iaIds = ids;
              ex.sources.archive.iaId = ids[0];
              ex.sources.archive.downloads = Math.max(ex.sources.archive.downloads || 0, b.sources.archive.downloads || 0);
            }
          }
          if (b.sources.gutenberg && b.sources.gutenberg.editions.length) {
            if (!ex.sources.gutenberg) ex.sources.gutenberg = b.sources.gutenberg;
            else {
              const seen = new Set(ex.sources.gutenberg.editions.map(e => e.gId));
              for (const ed of b.sources.gutenberg.editions) {
                if (!seen.has(ed.gId)) ex.sources.gutenberg.editions.push(ed);
              }
            }
          }
          ex._rank = Math.max(ex._rank, b._rank + bonus) + 10;
        } else {
          const clone = Object.assign({}, b, { _rank: (b._rank || 0) + bonus });
          targetMap.set(b.mergeKey, clone);
        }
      };
      const pushBook = (b, bonus = 0) => {
        if (!b || !b.title || !b.mergeKey) return;
        if (lang !== "all" && !matchesLanguageWorker(b.title, b.langs, lang)) {
          // Hold non-spam fallback items in case strict language filter drops below safe threshold
          if (!EN_CLASSIC_OR_TEXTBOOK_RE.test(b.title)) pushToMap(langFallback, b, bonus);
          return;
        }
        pushToMap(merged, b, bonus);
      };

      const normIa = (d, isHiLane) => {
        const iaId = String((d && d.identifier) || "").trim();
        if (!iaId) return null;
        const title = String(Array.isArray(d.title) ? d.title[0] : (d.title || iaId)).trim();
        const author = String(Array.isArray(d.creator) ? d.creator[0] : (d.creator || "Archive Contributor")).trim();
        const subj = Array.isArray(d.subject) ? d.subject.slice(0, 5).join(", ") : String(d.subject || "");
        if (isSpamOrNonBookWorker(iaId, title, subj)) return null;
        if (!matchesCategoryWorker(title, subj, cat)) return null;
        const rawLangs = Array.isArray(d.language) ? d.language : (d.language ? [d.language] : []);
        const langs = rawLangs.map(x => String(x).toLowerCase());
        const detected = detectCategoryWorker(title, subj);
        const bookCat = cat !== "all" ? cat : detected;
        const coverUrl = "https://archive.org/services/img/" + encodeURIComponent(iaId);
        const dl = Number(d.downloads || 0);
        const rank = 65 + Math.max(-25, Math.min(20, Math.round((scoreIaIdWorker(iaId) - 50) * 0.6))) +
          (dl > 0 ? Math.min(14, Math.floor(Math.log10(dl + 1) * 3)) : 0) +
          (isHiLane ? 45 : 0);
        return {
          id: "archive:" + iaId,
          mergeKey: (cleanTitleCoreWorker(title).slice(0, 48) || iaId) + "|" + authorLastWorker(author),
          title, author, category: bookCat, langs,
          summary: (subj ? "Archive.org • " + subj : "Internet Archive Edition") + (d.year ? " (" + d.year + ")" : ""),
          coverUrl, directCoverUrl: coverUrl,
          sources: { archive: { olKey: null, iaIds: [iaId], iaId, coverId: null, coverUrl, directCoverUrl: coverUrl, downloads: dl, isPublicAccess: true }, gutenberg: null },
          altChecked: { archive: true, gutenberg: false },
          _rank: rank
        };
      };

      if (hiData && hiData.response && Array.isArray(hiData.response.docs)) {
        for (const d of hiData.response.docs) pushBook(normIa(d, true));
      }
      if (iaData && iaData.response && Array.isArray(iaData.response.docs)) {
        for (const d of iaData.response.docs) pushBook(normIa(d, false));
      }
      if (olData && Array.isArray(olData.docs)) {
        for (let i = 0; i < olData.docs.length; i++) {
          const doc = olData.docs[i];
          const uniqueIa = [...new Set((Array.isArray(doc.ia) ? doc.ia : []).map(x => String(x || "").trim()).filter(Boolean))]
            .sort((a, b) => scoreIaIdWorker(b) - scoreIaIdWorker(a));
          const bestIaId = uniqueIa[0];
          if (!bestIaId) continue;
          const title = String(doc.title || "Untitled Open Book").trim();
          const author = String((doc.author_name && doc.author_name[0]) || "Unknown Author").trim();
          const subj = (doc.subject || []).slice(0, 5).join(", ");
          if (isSpamOrNonBookWorker(bestIaId, title, subj)) continue;
          if (!matchesCategoryWorker(title, subj, cat)) continue;
          const coverId = doc.cover_i || null;
          const coverUrl = coverId ? "/api/cover/" + coverId : ("https://archive.org/services/img/" + encodeURIComponent(bestIaId));
          const directCoverUrl = coverId ? "https://covers.openlibrary.org/b/id/" + coverId + "-M.jpg?default=false" : coverUrl;
          const langs = Array.isArray(doc.language) ? doc.language.map(x => String(x).toLowerCase()) : [];
          const id = doc.key || (doc.cover_edition_key ? "/books/" + doc.cover_edition_key : ("ol-" + page + "-" + i));
          pushBook({
            id,
            mergeKey: (cleanTitleCoreWorker(title).slice(0, 48) || id) + "|" + authorLastWorker(author),
            title, author, category: cat !== "all" ? cat : detectCategoryWorker(title, subj), langs,
            summary: subj ? "Subjects: " + subj + " (" + (doc.first_publish_year || "Archive") + ")" : "Open Library + Archive edition.",
            coverUrl, directCoverUrl,
            sources: { archive: { olKey: doc.key || null, iaIds: uniqueIa, iaId: bestIaId, coverId, coverUrl, directCoverUrl, downloads: 0, isPublicAccess: doc.ebook_access === "public" || Boolean(doc.public_scan_b) }, gutenberg: null },
            altChecked: { archive: true, gutenberg: false },
            _rank: 62 + (coverId ? 8 : 0)
          });
        }
      }
      if (gData && Array.isArray(gData.results)) {
        for (const gb of gData.results) {
          if (!gb || !gb.formats) continue;
          const entries = Object.entries(gb.formats);
          const findFmt = (p, noZip = true) => {
            const m = entries.find(([k, v]) => k.toLowerCase().startsWith(p) && v && (!noZip || !String(v).toLowerCase().endsWith(".zip")));
            return m ? m[1] : null;
          };
          const htmlUrl = findFmt("text/html", true), epubUrl = findFmt("application/epub+zip", false), txtUrl = findFmt("text/plain", true);
          if (!htmlUrl && !epubUrl && !txtUrl) continue;
          const title = String(gb.title || "Untitled Classic").trim();
          const subj = [...(gb.subjects || []), ...(gb.bookshelves || [])].slice(0, 4).join(", ");
          if (!matchesCategoryWorker(title, subj, cat)) continue;
          let author = String((gb.authors && gb.authors[0] && gb.authors[0].name) || "Unknown Author").trim();
          if (author.includes(",")) {
            const pts = author.split(",").map(s => s.trim()).filter(Boolean);
            if (pts.length >= 2) author = pts[1] + " " + pts[0];
          }
          const cov = findFmt("image/jpeg", false) || "";
          const edition = { gId: gb.id, title, downloadCount: Number(gb.download_count || 0), htmlUrl, epubUrl, txtUrl, coverUrl: cov, pageUrl: "https://www.gutenberg.org/ebooks/" + gb.id };
          pushBook({
            id: "gutenberg:" + gb.id,
            mergeKey: (cleanTitleCoreWorker(title).slice(0, 48) || String(gb.id)) + "|" + authorLastWorker(author),
            title, author, category: cat !== "all" ? cat : detectCategoryWorker(title, subj),
            langs: Array.isArray(gb.languages) ? gb.languages.map(x => String(x).toLowerCase()) : [],
            summary: subj ? "Project Gutenberg • " + subj : "Project Gutenberg classic.",
            coverUrl: cov, directCoverUrl: cov,
            sources: { archive: null, gutenberg: { editions: [edition] } },
            altChecked: { archive: false, gutenberg: true },
            _rank: 80
          });
        }
      }

      // Never-Empty Fallback: if strict language filter leaves < 5 items, gracefully fill from non-spam fallback pool
      if (merged.size < 5 && langFallback.size > 0) {
        const extras = Array.from(langFallback.values()).sort((a, b) => (b._rank || 0) - (a._rank || 0));
        for (const ex of extras) {
          if (merged.size >= 20) break;
          if (!merged.has(ex.mergeKey)) merged.set(ex.mergeKey, ex);
        }
      }

      const books = Array.from(merged.values())
        .sort((a, b) => (b._rank || 0) - (a._rank || 0))
        .slice(0, 20)
        .map(({ _rank, ...rest }) => rest);

      const payload = JSON.stringify({ ok: true, cat, page, books, hasMore: true });
      const headers = securityHeaders({
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": books.length ? "public, max-age=300, s-maxage=1800" : "no-store"
      });
      const response = new Response(payload, { status: 200, headers });
      if (books.length) ctx.waitUntil(cache.put(cacheKey, response.clone()));
      return response;
    }

    // 0E-2. Edge-Cached Archive.org Metadata Proxy (1-hour cache, trimmed payload for fast mobile reader open)
    if (url.pathname.startsWith("/api/archive-meta/") && request.method === "GET") {
      const iaId = decodeURIComponent(url.pathname.replace("/api/archive-meta/", "")).trim();
      if (!/^[a-zA-Z0-9._-]{2,140}$/.test(iaId)) {
        return jsonResponse({ error: "Invalid Archive ID" }, 400);
      }
      const cache = caches.default;
      const cacheKey = new Request(origin + "/api/archive-meta/" + encodeURIComponent(iaId), { method: "GET" });
      const cached = await cache.match(cacheKey);
      if (cached) return cached;

      try {
        const upstream = await fetch("https://archive.org/metadata/" + encodeURIComponent(iaId), {
          redirect: "follow",
          headers: { "User-Agent": "OpenBookFeed/3.0 (Open Access Digital Library)" },
          cf: { cacheEverything: true, cacheTtl: 3600 }
        });
        if (!upstream.ok) {
          return jsonResponse({ error: "Metadata unavailable" }, 502);
        }
        const raw = await upstream.json();
        const trimmed = {
          metadata: raw && raw.metadata ? {
            collection: raw.metadata.collection,
            "access-restricted-item": raw.metadata["access-restricted-item"]
          } : {},
          files: Array.isArray(raw && raw.files)
            ? raw.files
                .filter(f => f && f.name && /\.(pdf|epub|html|htm|txt)$/i.test(String(f.name)))
                .map(f => ({ name: f.name, size: f.size, source: f.source, private: f.private }))
            : []
        };
        const response = new Response(JSON.stringify(trimmed), {
          status: 200,
          headers: securityHeaders({
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "public, max-age=1800, s-maxage=3600"
          })
        });
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
        return response;
      } catch (_) {
        return jsonResponse({ error: "Metadata error" }, 502);
      }
    }

    // 0F. Theme-Aware Project Gutenberg Reader Proxy (hardened CSP + sanitizer)
    if (url.pathname === "/api/gutenberg-read" && request.method === "GET") {
      let targetUrl;
      try {
        targetUrl = new URL(url.searchParams.get("url") || "");
      } catch (_) {
        return new Response("Invalid URL", { status: 400, headers: securityHeaders() });
      }
      if (targetUrl.protocol !== "https:" || !ALLOWED_GUTENBERG_HOSTS.has(targetUrl.hostname.toLowerCase())) {
        return new Response("Host not allowed", { status: 403, headers: securityHeaders() });
      }

      const rawTheme = String(url.searchParams.get("theme") || "dark").toLowerCase();
      const readerTheme = ["dark", "sepia", "light"].includes(rawTheme) ? rawTheme : "dark";

      const cache = caches.default;
      const cacheKey = new Request(origin + "/api/gutenberg-read?url=" + encodeURIComponent(targetUrl.toString()) + "&theme=" + readerTheme, { method: "GET" });
      const cached = await cache.match(cacheKey);
      if (cached) return cached;

      try {
        const upstream = await fetch(targetUrl.toString(), {
          redirect: "follow",
          headers: { "User-Agent": "OpenBookFeed/3.0 (Open Access Digital Library)" },
          cf: { cacheEverything: true, cacheTtl: 86400 }
        });
        if (!upstream.ok) {
          return new Response("Could not load Gutenberg content.", { status: 502, headers: securityHeaders() });
        }

        const ctype = (upstream.headers.get("Content-Type") || "").toLowerCase();
        const rawText = await upstream.text();
        const readerCss = buildReaderCss(readerTheme);
        const safeHref = escapeHtmlBasic(targetUrl.toString());

        let finalHtml = "";
        if (ctype.includes("text/html") || /<html|<body|<p/i.test(rawText.slice(0, 600))) {
          const sanitized = sanitizeGutenbergHtml(rawText);
          const baseTag = '<base href="' + safeHref + '" target="_blank">';
          const themedHtml = /<html\b[^>]*>/i.test(sanitized)
            ? sanitized.replace(/<html\b([^>]*)>/i, (_, attrs) => '<html' + attrs.replace(/\sdata-ob-theme="[^"]*"/gi, "") + ' data-ob-theme="' + readerTheme + '">')
            : '<html data-ob-theme="' + readerTheme + '"><head><meta charset="UTF-8">' + baseTag + readerCss + "</head><body>" + sanitized + "</body></html>";
          finalHtml = /<head[^>]*>/i.test(themedHtml)
            ? themedHtml.replace(/<head[^>]*>/i, m => m + baseTag + readerCss)
            : themedHtml.replace(/<html[^>]*>/i, m => m + "<head><meta charset='UTF-8'>" + baseTag + readerCss + "</head>");
        } else {
          finalHtml = '<!DOCTYPE html><html data-ob-theme="' + readerTheme + '"><head><meta charset="UTF-8">' + readerCss + "</head><body><pre>" + escapeHtmlBasic(rawText) + "</pre></body></html>";
        }

        const response = new Response(finalHtml, {
          status: 200,
          headers: securityHeaders({
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "public, max-age=86400",
            "Content-Security-Policy": "sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox; default-src 'none'; img-src https: data:; style-src 'unsafe-inline';"
          })
        });
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
        return response;
      } catch (_) {
        return new Response("Error loading Gutenberg book.", { status: 502, headers: securityHeaders() });
      }
    }

    // 1. Index Book for SEO Sitemap & Clean Share URLs
    if (url.pathname === "/api/index-book" && request.method === "POST") {
      const ip = getClientIp(request);
      if (!checkRateLimit("idx:" + ip, 15, 60000)) {
        return jsonResponse({ ok: false, error: "Rate limit exceeded." }, 429);
      }
      try {
        await ensureSeoTable(env);
        const body = await request.json();
        const canonicalId = String(body.canonicalId || "").trim();
        const title = String(body.title || "").replace(/\s+/g, " ").trim().slice(0, 200);
        if (!canonicalId || canonicalId.length > 160 || !/^(?:\/works\/|\/books\/|archive:|gutenberg:|ol-)/i.test(canonicalId)) {
          return jsonResponse({ ok: false, error: "Invalid canonicalId" }, 400);
        }
        if (title.length < 2 || hasSpamLink(title)) {
          return jsonResponse({ ok: false, error: "Invalid title" }, 400);
        }

        const rawIa = body.iaId ? String(body.iaId).trim() : "";
        const iaId = /^[a-zA-Z0-9._-]{2,140}$/.test(rawIa) ? rawIa : null;
        const rawG = Number(body.gId || 0);
        const gId = Number.isInteger(rawG) && rawG > 0 && rawG < 10000000 ? rawG : null;
        if (!iaId && !gId) {
          return jsonResponse({ ok: false, error: "Valid Archive or Gutenberg ID required" }, 400);
        }

        const rawSlug = String(body.slug || "").trim().toLowerCase();
        const slug = /^[a-z0-9-]{2,80}$/.test(rawSlug) ? rawSlug : makeSlug(title, canonicalId);
        const author = String(body.author || "").replace(/\s+/g, " ").trim().slice(0, 120);
        const rawCover = String(body.coverUrl || "").trim().slice(0, 300);
        const coverUrl = isValidCoverUrl(rawCover) ? rawCover : "";
        const pref = body.preferredSource === "gutenberg" ? "gutenberg" : "archive";

        await env.DB.prepare(
          "INSERT INTO seo_books (slug, canonical_id, title, author, ia_id, g_id, cover_url, preferred_source, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP) " +
          "ON CONFLICT(slug) DO UPDATE SET title = excluded.title, " +
          "author = COALESCE(NULLIF(excluded.author,''), seo_books.author), " +
          "ia_id = COALESCE(excluded.ia_id, seo_books.ia_id), " +
          "g_id = COALESCE(excluded.g_id, seo_books.g_id), " +
          "cover_url = COALESCE(NULLIF(excluded.cover_url,''), seo_books.cover_url), " +
          "preferred_source = excluded.preferred_source, updated_at = CURRENT_TIMESTAMP"
        ).bind(slug, canonicalId, title, author, iaId, gId, coverUrl, pref).run();

        return jsonResponse({ ok: true, slug });
      } catch (_) {
        return jsonResponse({ ok: false }, 200);
      }
    }

    // 2. Fetch existing metrics & comment counts
    if (url.pathname === "/api/metrics" && request.method === "POST") {
      try {
        await ensureMetricsTable(env);
        const { ids = [] } = await request.json();
        const uniqueIds = [...new Set((Array.isArray(ids) ? ids : []).filter(Boolean).map(String))].slice(0, 60);
        if (!uniqueIds.length) return jsonResponse({ metrics: {} });

        const idToHash = {};
        const hashes = [];
        for (const id of uniqueIds) {
          const h = await makeBookHash(id);
          idToHash[id] = h;
          hashes.push(h);
        }

        const placeholders = hashes.map(() => "?").join(",");
        const { results } = await env.DB.prepare(
          "SELECT book_hash, likes, dislikes, reads FROM book_metrics WHERE book_hash IN (" + placeholders + ")"
        ).bind(...hashes).all();

        const commentCounts = {};
        try {
          await ensureCommentsTable(env);
          const cRes = await env.DB.prepare(
            "SELECT book_hash, COUNT(*) as cnt FROM book_comments WHERE book_hash IN (" + placeholders + ") GROUP BY book_hash"
          ).bind(...hashes).all();
          for (const row of cRes.results || []) commentCounts[row.book_hash] = Number(row.cnt || 0);
        } catch (_) {}

        const byHash = {};
        for (const row of results || []) {
          byHash[row.book_hash] = {
            likes: Number(row.likes || 0),
            dislikes: Number(row.dislikes || 0),
            reads: Number(row.reads || 0)
          };
        }

        const metrics = {};
        for (const id of uniqueIds) {
          const h = idToHash[id];
          if (byHash[h] || commentCounts[h]) {
            metrics[id] = {
              hash: h,
              likes: byHash[h] ? byHash[h].likes : 0,
              dislikes: byHash[h] ? byHash[h].dislikes : 0,
              reads: byHash[h] ? byHash[h].reads : 0,
              commentsCount: commentCounts[h] || 0
            };
          }
        }
        return jsonResponse({ metrics });
      } catch (_) {
        return jsonResponse({ metrics: {} }, 200);
      }
    }

    // 3. Like / Dislike (strictly validated + rate limited)
    if (url.pathname === "/api/react" && request.method === "POST") {
      const ip = getClientIp(request);
      if (!checkRateLimit("react:" + ip, 30, 60000)) {
        return jsonResponse({ error: "Too many requests. Please try again in a moment." }, 429);
      }
      try {
        await ensureMetricsTable(env);
        const body = await request.json();
        const canonicalId = String(body.canonicalId || "").trim();
        const action = normalizeVoteValue(body.action);
        const prevVote = normalizeVoteValue(body.prevVote);

        if (!canonicalId || canonicalId.length > 160) {
          return jsonResponse({ error: "Missing book id" }, 400);
        }
        if (action === undefined || prevVote === undefined) {
          return jsonResponse({ error: "Invalid vote action" }, 400);
        }

        const bookHash = await makeBookHash(canonicalId);
        let likeDelta = 0;
        let dislikeDelta = 0;
        if (prevVote === "like") likeDelta -= 1;
        if (prevVote === "dislike") dislikeDelta -= 1;
        if (action === "like") likeDelta += 1;
        if (action === "dislike") dislikeDelta += 1;

        await env.DB.prepare(
          "INSERT INTO book_metrics (book_hash, likes, dislikes, reads, updated_at) VALUES (?, ?, ?, 0, CURRENT_TIMESTAMP) " +
          "ON CONFLICT(book_hash) DO UPDATE SET likes = MAX(0, book_metrics.likes + ?), dislikes = MAX(0, book_metrics.dislikes + ?), updated_at = CURRENT_TIMESTAMP"
        ).bind(bookHash, Math.max(0, likeDelta), Math.max(0, dislikeDelta), likeDelta, dislikeDelta).run();

        const row = await env.DB.prepare(
          "SELECT book_hash, likes, dislikes, reads FROM book_metrics WHERE book_hash = ?"
        ).bind(bookHash).first();
        return jsonResponse({ ok: true, metric: row });
      } catch (_) {
        return jsonResponse({ error: "Database error" }, 500);
      }
    }

    // 4. Read tracking (rate limited)
    if (url.pathname === "/api/read" && request.method === "POST") {
      const ip = getClientIp(request);
      if (!checkRateLimit("read:" + ip, 30, 60000)) {
        return jsonResponse({ ok: false, error: "Rate limited" }, 429);
      }
      try {
        await ensureMetricsTable(env);
        const body = await request.json();
        const canonicalId = String(body.canonicalId || "").trim();
        if (!canonicalId || canonicalId.length > 160) {
          return jsonResponse({ error: "Missing book id" }, 400);
        }
        const bookHash = await makeBookHash(canonicalId);
        await env.DB.prepare(
          "INSERT INTO book_metrics (book_hash, likes, dislikes, reads, updated_at) VALUES (?, 0, 0, 1, CURRENT_TIMESTAMP) " +
          "ON CONFLICT(book_hash) DO UPDATE SET reads = book_metrics.reads + 1, updated_at = CURRENT_TIMESTAMP"
        ).bind(bookHash).run();
        const row = await env.DB.prepare(
          "SELECT book_hash, likes, dislikes, reads FROM book_metrics WHERE book_hash = ?"
        ).bind(bookHash).first();
        return jsonResponse({ ok: true, metric: row });
      } catch (_) {
        return jsonResponse({ error: "Database error" }, 500);
      }
    }

    // 5. Shared Comments (unified link/spam filter + duplicate guard + rate limit)
    if (url.pathname === "/api/comments" && request.method === "POST") {
      const ip = getClientIp(request);
      try {
        await ensureCommentsTable(env);
        const body = await request.json();
        const canonicalId = String(body.canonicalId || "").trim();
        if (!canonicalId || canonicalId.length > 160) {
          return jsonResponse({ ok: false, error: "Missing book id" }, 400);
        }

        const bookHash = await makeBookHash(canonicalId);
        const cleanComment = typeof body.comment === "string"
          ? body.comment.replace(/\s+/g, " ").trim().slice(0, MAX_COMMENT_CHARS)
          : "";

        if (cleanComment) {
          if (!checkRateLimit("cmt_post:" + ip, 5, 60000)) {
            return jsonResponse({ ok: false, error: "Too many comments! Please wait 1 minute before posting again." }, 429);
          }
          if (cleanComment.length < 2) {
            return jsonResponse({ ok: false, error: "Comment is too short." }, 400);
          }
          if (hasSpamLink(cleanComment)) {
            return jsonResponse({ ok: false, error: "Website links are not allowed in comments." }, 400);
          }
          if (/(.)\1{9,}/.test(cleanComment)) {
            return jsonResponse({ ok: false, error: "Spam or repeated characters are not allowed." }, 400);
          }

          const latest = await env.DB.prepare(
            "SELECT comment_text FROM book_comments WHERE book_hash = ? ORDER BY id DESC LIMIT 1"
          ).bind(bookHash).first();
          if (latest && String(latest.comment_text || "").toLowerCase() === cleanComment.toLowerCase()) {
            return jsonResponse({ ok: false, error: "This exact comment was already posted." }, 409);
          }

          await env.DB.prepare(
            "INSERT INTO book_comments (book_hash, comment_text) VALUES (?, ?)"
          ).bind(bookHash, cleanComment).run();
        } else if (!checkRateLimit("cmt_get:" + ip, 45, 60000)) {
          return jsonResponse({ ok: false, error: "Too many requests." }, 429);
        }

        const { results } = await env.DB.prepare(
          "SELECT id, comment_text, created_at FROM book_comments WHERE book_hash = ? ORDER BY id DESC LIMIT 100"
        ).bind(bookHash).all();
        return jsonResponse({ ok: true, comments: results || [] });
      } catch (_) {
        return jsonResponse({ ok: false, error: "Database error" }, 500);
      }
    }

    // 6. Homepage HTML with Cloudflare Edge country detection + per-country Edge Cache (saves Free-tier CPU)
    if ((url.pathname === "/" || url.pathname === "/index.html") && request.method === "GET") {
      try {
        const userCountry = String((request.cf && request.cf.country) || "").toUpperCase() || "XX";
        const cache = caches.default;
        const cacheKey = new Request(origin + "/?cf_country=" + encodeURIComponent(userCountry), { method: "GET" });
        const cached = await cache.match(cacheKey);
        if (cached) return cached;

        const assetRes = await env.ASSETS.fetch(request);
        const ctype = (assetRes.headers.get("Content-Type") || "").toLowerCase();
        if (ctype.includes("text/html")) {
          let html = await assetRes.text();
          html = html.replace(
            "</head>",
            "<script>window.__USER_COUNTRY__=" + safeJsonForScript(userCountry === "XX" ? "" : userCountry) + ";</script>\n</head>"
          );
          const response = new Response(html, {
            status: assetRes.status,
            headers: securityHeaders({
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "public, max-age=180, s-maxage=600",
              "Vary": "CF-IPCountry"
            }, true)
          });
          ctx.waitUntil(cache.put(cacheKey, response.clone()));
          return response;
        }
        return assetRes;
      } catch (_) {
        return env.ASSETS.fetch(request);
      }
    }

    return env.ASSETS.fetch(request);
  }
};
