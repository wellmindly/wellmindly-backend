/**
 * Deterministic crisis detection, shared by TalkMindly and WriteMindly chat.
 *
 * This is the safety net that works with no AI, no network and no database.
 * It is tuned for RECALL: a false positive shows a student a helpline they did
 * not need, a false negative can cost a life. When in doubt, a phrase is in.
 *
 * Deliberately NOT matched (too common as everyday hyperbole):
 *   "this assignment is killing me", "my mom will kill me", "I'm dying to see
 *   it", "I could die of embarrassment", "dying of laughter".
 * Deliberately matched even though they can be hyperbole (recall wins):
 *   "I want to die", "I'm going to die" (existing behaviour), "can't do this
 *   anymore", "want to disappear", "cut myself" (also "I cut myself shaving").
 *
 * Matching runs on a normalised copy of the text: lower case, accents and
 * apostrophes removed, light leetspeak undone inside words (k1ll mys3lf),
 * punctuation turned into spaces, and runs of repeated letters collapsed
 * (dieeee). Two collapse variants are tried so "kill" is not damaged.
 */

export interface CrisisResult {
  isCrisis: boolean;
  /** Ids of the rules that matched (for logs and tests, never shown to users). */
  matches: string[];
}

const SELF = '(?:my\\s*self|mi\\s*self)';
const WANT = '(?:feel(?:ing)?\\s+like|want(?:s|ed|ing)?|wanna|wana|wnt|need(?:s|ed)?|ready|decided|deciding|planning|plan|trying|tryna|try|going|gonna|about|thinking\\s+(?:about|of)|think\\s+(?:about|of)|should|just|ill|i\\s+will|time)\\s*(?:to\\s*|2\\s*)?';
const NEG_WANT = '(?:dont|dnt|dun|don|idont|idnt|do\\s+not|didnt|no\\s+longer|never|cant|cannot|can\\s+not|not)\\s+(?:really\\s+)?(?:want|wanna|wana|wnt|wish)(?:\\s+to|\\s*na)?\\s*';
const HARM_VERB = '(?:kill|killing|kil|off|end|ending|hurt|hurting|harm|harming|injure|injuring|hang|hanging|shoot|shooting|stab|stabbing|drown|drowning|poison|poisoning|burn|burning|cut|cutting|slit|slitting|starve|starving|suffocate|suffocating|strangle|strangling|choke|choking|electrocute|electrocuting|unalive|unaliving)';

interface Rule {
  id: string;
  re: RegExp;
}

const rules: Rule[] = [
  // --- Suicide words and misspellings -------------------------------------
  { id: 'suicide-word', re: /\bsu+i?c+i?d+(?:e|es|al|ial|ing|ed)?\b/ },
  { id: 'suicide-spaced', re: /\bsui\s*cide\b|\bsuicid/ },
  { id: 'slang-kms', re: /\b(?:kms|kys)\b/ },
  { id: 'unalive', re: /\bunaliv\w*/ },
  { id: 'self-harm-word', re: /\bself\s*(?:harm|injur|mutilat|hurt)\w*|\bselfharm\w*|\bselfinjur\w*/ },
  { id: 'suicide-note', re: /\b(?:goodbye|good\s+bye|farewell)\s+(?:letter|note)\b/ },

  // --- Killing / harming oneself ------------------------------------------
  { id: 'harm-myself', re: new RegExp(`\\b${HARM_VERB}\\s+${SELF}\\b`) },
  { id: 'harm-myself-glued', re: /\b(?:kill|hurt|harm|hang|cut|end)(?:ing)?myself\b/ },
  { id: 'kill-me-plea', re: /\b(?:please|just|somebody|someone|somebody\s+please|someone\s+please)\s+(?:just\s+)?(?:kill|end)\s+me\b/ },
  { id: 'take-my-life', re: /\b(?:kill|killing|end|ending|take|taking|give\s+up)\s+(?:my|mah)\s+(?:own\s+)?life\b/ },
  { id: 'take-own-life', re: /\b(?:take|taking|took|end|ending)\s+(?:my\s+)?own\s+life\b/ },
  { id: 'end-it-all', re: /\bend\s+it\s+all\b/ },
  { id: 'want-to-end-it', re: new RegExp(`\\b${WANT}end(?:ing)?\\s+(?:it|everything|this\\s+all|all\\s+of\\s+it)\\b`) },
  { id: 'end-pain', re: /\bend\s+(?:my|the)\s+(?:pain|suffering|misery)\b/ },
  { id: 'deserve-to-die', re: /\bdeserve\s+to\s+(?:die|be\s+dead|not\s+be\s+alive|suffer\s+and\s+die)\b/ },
  { id: 'attempt', re: /\b(?:attempt(?:ed|ing)?|tried|trying)\s+to\s+(?:kill|end\s+(?:it|my\s+life)|die|hang|overdose|commit)\b/ },

  // --- Wanting to die / not exist -----------------------------------------
  { id: 'want-to-die', re: new RegExp(`\\b${WANT}(?:be\\s+)?(?:die|dead|died)\\b`) },
  { id: 'going-to-die', re: /\b(?:going|gonna)\s+(?:to\s+)?die\b/ },
  { id: 'wish-dead', re: /\bwish(?:ed|ing)?\s+(?:i|that\s+i|i\s+was|i\s+were)?\s*(?:was|were|wasnt|werent|would|could|had|id)?\s*(?:just\s+)?(?:never\s+(?:been\s+)?born|dead|not\s+alive|wasnt\s+alive|werent\s+alive|not\s+exist|never\s+existed|disappear|vanish|cease\s+to\s+exist)\b/ },
  { id: 'wish-die', re: /\b(?:wish|hope|hoping|pray)\s+(?:i|that\s+i|id)\s+(?:would\s+|could\s+)?(?:just\s+)?(?:die|dead|get\s+hit|get\s+killed|not\s+wake\s+up|never\s+wake\s+up|fall\s+asleep\s+and\s+never)\b/ },
  { id: 'never-wake', re: /\b(?:sleep\s+forever|never\s+wake\s+up|not\s+wake\s+up|never\s+wake\s+up\s+again)\b/ },
  { id: 'rather-be-dead', re: /\b(?:rather\s+(?:be\s+)?dead|better\s+(?:off\s+)?dead|better\s+off\s+if\s+i\s+(?:was|were|wasnt|werent|died|disappeared|was\s+gone|never|didnt\s+exist|was\s+not)|rather\s+die)\b/ },
  { id: 'disappear', re: new RegExp(`\\b${WANT}(?:just\\s+)?(?:disappear|vanish|stop\\s+existing|not\\s+exist|not\\s+be\\s+(?:alive|here|around|in\\s+this\\s+world)|be\\s+gone\\s+forever|cease\\s+to\\s+exist)\\b`) },
  { id: 'dont-want-live', re: new RegExp(`\\b${NEG_WANT}(?:to\\s+)?(?:live|living|exist|existing|be\\s+alive|be\\s+around\\s+(?:any\\s*more|anymore)|wake\\s*up|go\\s+on|going\\s+on|carry\\s+on|continue|keep\\s+going|be\\s+here\\s+(?:any\\s*more|anymore|any\\s+longer)|be\\s+in\\s+this\\s+world|be\\s+on\\s+this\\s+earth)\\b`) },
  { id: 'dont-want-here-anymore', re: /\b(?:dont|do\s+not|no\s+longer)\s+(?:want|wanna)\s*(?:to\s*)?(?:be\s+)?(?:here|alive)\s+(?:any\s*more|anymore|any\s+longer)\b/ },
  { id: 'wont-be-around', re: /\b(?:wont|will\s+not|wont\s+even)\s+be\s+(?:here|around|alive)\s+(?:much\s+longer|tomorrow|any\s*more|anymore|next\s+(?:week|month))\b/ },

  // --- Hopelessness, burden, no way out -----------------------------------
  { id: 'no-reason-to-live', re: /\b(?:no|not\s+any|dont\s+have\s+(?:a|any)|without\s+(?:a|any)|lost\s+(?:my|the)|lost\s+all)\s+(?:reason|point|purpose|will|hope)\s+(?:to|in|for|left)?\s*(?:live|living|life|go\s+on|going\s+on|carry\s+on|be\s+alive|exist|existing|continue|left)\b/ },
  { id: 'nothing-to-live-for', re: /\bnothing\s+(?:left\s+)?(?:to\s+live\s+for|worth\s+living\s+for)\b/ },
  { id: 'not-worth-living', re: /\bnot\s+worth\s+living\b|\blife\s+(?:is\s+)?(?:not|isnt|aint|no\s+longer)\s+worth\s+(?:it|living|anything)\b|\b(?:isnt|aint)\s+worth\s+living\b/ },
  { id: 'point-of-living', re: /\bwhats?\s+the\s+(?:point|use)\s+(?:of|in)\s+(?:living|life|going\s+on|being\s+alive|even\s+living|existing|continuing)\b/ },
  { id: 'point-no', re: /\b(?:no|zero)\s+point\s+(?:in|of)\s+(?:living|going\s+on|being\s+alive|life|existing|continuing)\b/ },
  { id: 'cant-go-on', re: /\b(?:cant|cannot|can\s+not|couldnt|could\s+not|wont\s+be\s+able\s+to)\s+(?:go\s+on|keep\s+going|carry\s+on|continue\s+(?:living|like\s+this)|live\s+(?:like\s+this|any\s*more|anymore)|(?:take|do|handle|bear|stand|survive|deal\s+with)\s+(?:it|this|life|any\s+of\s+this|everything)\s+(?:any\s*more|anymore|any\s+longer))\b/ },
  { id: 'cant-see-way', re: /\b(?:cant|cannot|dont)\s+see\s+(?:a|any|my)\s+(?:way\s+out|future|point\s+in\s+(?:living|going\s+on|anything|life))\b|\bno\s+way\s+out\b/ },
  { id: 'tired-of-life', re: /\b(?:tired|sick|done|over|exhausted|fed\s+up|finished)\s+(?:of|with)\s+(?:living|life|being\s+alive|existing)\b/ },
  { id: 'give-up-life', re: /\bgive\s+up\s+on\s+(?:life|living)\b|\bgiving\s+up\s+on\s+(?:life|living)\b|\bno\s+hope\s+(?:left|any\s*more|anymore)\b|\blost\s+all\s+hope\b/ },
  { id: 'better-without-me', re: /\b(?:better|happier|easier|safer)\s+(?:off\s+)?without\s+me\b|\bbetter\s+off\s+if\s+i\s+(?:was|were|wasnt|werent|died|disappeared|was\s+gone|never|didnt\s+exist|was\s+not)\b/ },
  { id: 'burden', re: /\b(?:im|i\s+am|i\s+feel\s+like\s+(?:a|such\s+a)|such\s+a)\s+(?:just\s+)?(?:a\s+|an\s+)?(?:burden|waste\s+of\s+space|waste\s+of\s+oxygen)\b/ },
  { id: 'world-without-me', re: /\b(?:world|everyone|everybody|they|family|parents|mom|dad)\s+(?:would|will|d)\s+(?:be\s+)?(?:better|happier|fine)\s+without\s+me\b/ },

  // --- Self-harm acts and methods -----------------------------------------
  { id: 'cut-body', re: /\b(?:cut|cutting|slit|slitting|slash|slashing|slice|slicing|open|opening)\s+(?:up\s+)?(?:my\s+)?(?:own\s+)?(?:wrist|wrists|veins?|throat|arms?|thighs?|legs?|skin|stomach)\b/ },
  { id: 'cutting-again', re: /\b(?:cutting\s+(?:again|myself)|(?:started|start|relapsed|relapse|back\s+to|went\s+back\s+to|urge\s+to|urges\s+to|urge\s+of)\s+(?:cutting|cut|self\s*harm\w*))\b/ },
  { id: 'overdose', re: /\boverdos(?:e|ed|es|ing)\b|\bod\s*(?:ing|ed)\s+(?:on|myself)\b|\bod\s+on\s+(?:pills|meds|tablets|painkillers)\b/ },
  { id: 'too-many-pills', re: /\b(?:took|take|taking|taken|swallow(?:ed)?|swallowing|downed|popped|popping)\s+(?:too\s+many|a\s+lot\s+of|a\s+handful\s+of|handful\s+of|a\s+whole\s+bottle\s+of|whole\s+bottle\s+of|an\s+entire\s+bottle\s+of|all\s+(?:of\s+)?(?:my|the))\s+(?:\w+\s+)?(?:pills?|tablets?|meds|medication|medicine|painkillers|paracetamol|tylenol|ibuprofen|aspirin|sleeping\s+pills|antidepressants)\b/ },
  { id: 'pills-to-die', re: /\b(?:pills?|tablets?|meds|rope|knife|blade|razor|gun|poison)\s+(?:to|so\s+i\s+can|and)\s+(?:die|end\s+it|kill\s+myself)\b|\b(?:bought|got|have|found)\s+(?:a\s+)?(?:rope|gun|knife|razor|blade|pills)\s+(?:to|for)\s+(?:die|end|kill|hang|cut)\b/ },
  { id: 'jump', re: /\b(?:jump|jumping|jumped|throw|throwing|fall|falling)\s+(?:myself\s+)?(?:off|from|out\s+of|over)\s+(?:the\s+|a\s+|my\s+|this\s+)?(?:roof|rooftop|bridge|building|balcony|cliff|terrace|window|tower|ledge|hostel|\w+\s+floor|top\s+of)\b/ },
  { id: 'jump-train', re: /\b(?:jump|jumping|throw|throwing|step|stepping|walk|walking)\s+(?:myself\s+)?(?:in\s+front\s+of|under|onto|into)\s+(?:a\s+|the\s+|an\s+|oncoming\s+)?(?:train|bus|car|metro|truck|traffic|lorry)\b/ },
  { id: 'thinking-of-death', re: /\b(?:thinking|thought|thoughts|think|thinks)\s+(?:about|of)\s+(?:jumping|hanging|dying|death|killing|ending|cutting|overdos\w+|disappearing|self\s*harm\w*)\b/ },
  { id: 'hang-tonight', re: /\b(?:hang|hanging|hung|noose)\s+(?:my\s*self|me)\b|\bnoose\b/ },


  // --- Added after review: more hopelessness, goodbye and intent phrasings ---
  { id: 'dont-see-point', re: /\b(?:dont|do\s+not|cant|cannot|no\s+longer)\s+see\s+(?:a|any|the)\s+(?:reason|point|purpose)(?=\s*$|\s+(?:any\s*more|anymore|honestly|really|at\s+all|to\s+(?:keep|go|live|continue|carry|be|exist|stay)|(?:in|of)\s+(?:living|life|going|continuing|anything|being|trying|everything|keeping|it\s+all|all\s+this|any\s+of)))/ },
  { id: 'goodbye-everyone', re: /\b(?:goodbye|good\s*bye|farewell)\s+(?:everyone|everybody|all|world|cruel\s+world|guys|friends|my\s+family|mom|dad|mum)\b/ },
  { id: 'nothing-matters', re: /\bnothing\s+(?:really\s+)?matters(?:\s+(?:any\s*more|anymore))?\b|\bdone\s+with\s+(?:everything|it\s+all|all\s+of\s+it|all\s+this)\b/ },
  { id: 'life-pointless', re: /\b(?:life|living|everything|existence|my\s+life)\s+(?:is|feels|seems|has\s+become)\s+(?:so\s+|just\s+|completely\s+|totally\s+|really\s+)?(?:pointless|meaningless|worthless|hopeless|empty)\b/ },
  { id: 'no-point-anymore', re: /\b(?:no|zero|theres\s+no)\s+point\s+(?:in\s+|of\s+)?(?:living|life|any\s*more|anymore|going\s+on|continuing|trying\s+any\s*more|trying\s+anymore|being\s+alive|existing)\b/ },
  { id: 'feel-like-disappearing', re: /\b(?:feel|feeling|felt)\s+like\s+(?:just\s+)?(?:disappearing|vanishing|dying|not\s+existing|being\s+dead|not\s+being\s+here|not\s+being\s+alive)\b/ },
  { id: 'wish-disappear', re: /\b(?:want|wanna|wish|wished|wishing|hope|need)\s+(?:i|to|id)\s+(?:could\s+|would\s+)?(?:just\s+)?(?:disappear|vanish|go\s+away\s+forever)\b/ },
  { id: 'pain-to-stop', re: /\b(?:want|wanna|need|wish|hope)\s+(?:the\s+|my\s+|this\s+)?(?:pain|hurt|hurting|suffering|misery|it\s+all|everything|all\s+of\s+it|all\s+this)\s+to\s+(?:just\s+)?(?:stop|end|be\s+over|go\s+away|disappear)\b/ },
  { id: 'what-if-not-exist', re: /\b(?:what\s+if|if|wish|imagine|id\s+rather)\s+(?:i|id)\s+(?:just\s+)?(?:didnt\s+exist|did\s+not\s+exist|never\s+existed|never\s+exist|disappeared|vanished|died|was\s+gone|were\s+gone|wasnt\s+here|werent\s+here|wasnt\s+around|never\s+born|was\s+never\s+born|stopped\s+existing|didnt\s+wake\s+up)\b/ },
  { id: 'nobody-would-miss', re: /\b(?:nobody|no\s*one|noone|no\s+body)\s+(?:would\s+|will\s+|wouldnt\s+|even\s+|really\s+)+(?:notice|miss|care)\s+(?:if\s+i|about\s+me|that\s+i|when\s+i|me\b|i\b)|\b(?:wouldnt|would\s+not|wont)\s+(?:even\s+)?(?:notice|miss)\s+(?:if\s+i|me\b)/ },
  { id: 'last-message', re: /\b(?:last|final)\s+(?:message|post|goodbye|note|letter)\b/ },
  { id: 'ending-it-now', re: /\b(?:ending|end)\s+it\s+(?:tonight|today|now|soon|tomorrow|this\s+(?:week|weekend|evening|morning))\b|\b(?:im|i\s+am|ill|i\s+will)\s+(?:be\s+)?end(?:ing)?\s+it\b/ },
  { id: 'gone-soon', re: /\b(?:ill|i\s+will|im\s+going\s+to|im\s+gonna)\s+(?:be\s+)?gone\s+(?:soon|tonight|tomorrow|for\s+good|forever)\b/ },
  { id: 'giving-away', re: /\bgiv(?:e|ing|en)\s+away\s+(?:all\s+)?(?:of\s+)?(?:my|all\s+my)\s+(?:stuff|things|belongings|possessions|clothes|books|games|money)\b|\bwont\s+need\s+(?:it|them|these|this|any\s+of\s+it)\s+(?:any\s*more|anymore|where\s+im\s+going)\b/ },

  // --- Hinglish ------------------------------------------------------------
  { id: 'hinglish-marna', re: /\bmar\s*na\s+(?:hai|h|chahta|chahti|chahte|chahiye)\b|\bmar\s+ja(?:na|un|unga|ungi|ana|ane)\b|\bmar\s+jaana\b|\bmarjau\w*\b/ },
  { id: 'hinglish-jeena', re: /\bjee?na\s+nahi\b|\bjeene\s+ka\s+(?:man|mann|mood)\s+nahi\b|\bjeene\s+ki\s+(?:ichha|icha|wajah)\s+nahi\b|\bjee?na\s+nhi\b/ },
  { id: 'hinglish-khudkushi', re: /\bkhud\s*kushi\b|\bkhudkhushi\b|\bapni\s+jaan\s+de\b|\bjaan\s+de\s+d(?:unga|ungi|u|o)\b|\bzindagi\s+(?:khatam|khtm)\b|\bzindagi\s+se\s+(?:thak|tang)\b|\bmaut\s+chahta\b|\bsuicide\s+kar\b/ },
  { id: 'hinglish-khatam', re: /\bkhud\s+ko\s+(?:khatam|maar|mar)\b|\bapne\s+aap\s+ko\s+(?:khatam|maar|mar)\b|\bkhatam\s+kar\s+(?:\w+\s+)?(?:chahta|chahti|chahte)\b|\bsab\s+(?:kuch\s+)?khatam\s+kar\s+(?:dena|dun|dunga|dungi|du|loon|lun)\b/ },
  { id: 'hinglish-aatmahatya', re: /\baatmahatya\b|\batmahatya\b|\bjaan\s+lena\b/ },

  // --- Added in the 2026-12-04 crisis audit (recall gaps; additions only) ---
  // Hinglish: intent
  { id: 'hinglish-mar-jaun', re: /\bmarr?\s+ja+(?:u|un|on|unga|ungi|oonga|oongi)\b|\bmr\s+ja+na\s+chah\w*|\bmrna\s+(?:hai|h|chahta|chahti|chahte|chahiye)\b/ },
  { id: 'hinglish-marne-ka-mann', re: /\bmarne\s+ka\s+(?:mann?|dil|mood|irada|khayal)\b/ },
  { id: 'hinglish-maut', re: /\bmaut\s+(?:chahiye|chahta|chahti|aa\s+ja+ye|aaye)\b/ },
  { id: 'hinglish-jee-nahi-sakta', re: /\b(?:jee?\s+nahi?n?|nahi?n?\s+jee?)\s+(?:sakta|sakti|sakte|paunga|paungi)\b|\bnahi?n?\s+jee?na\b|\bj(?:ee|i|e)na\s+(?:nahi|nahin|nai|nhi)\b/ },
  { id: 'hinglish-jeene-ka-mann', re: /\bj(?:ee|i)ne\s+ka\s+(?:mann?|dil|mood)\s+(?:nahi|nahin|nai|nhi)\b|\bj(?:ee|i)ne\s+(?:ki|ka)\s+(?:koi\s+)?(?:wajah|vajah|faida|fayda|matlab|maksad|reason|point)\s+(?:nahi|nahin|nai|nhi)\b|\bkya\s+(?:fayda|faida|matlab)\s+(?:hai\s+)?j(?:ee|i)ne\s+ka\b|\bjee?\s+(?:ke|kar)\s+kya\s+kar\w*/ },
  { id: 'hinglish-zindagi', re: /\bzindagi\s+ka\s+koi\s+(?:matlab|maksad|fayda|faida)\s+nahi|\bzindagi\s+(?:bekar|bekaar|bojh)\b|\bthak\s+(?:gaya|gayi|gaye|chuka|chuki)\s+(?:hu\s+|hoon\s+|hun\s+|h\s+)?(?:zindagi|jeene|jine|life)\s+se\b|\bj(?:ee|i)na\s+mushkil\b|\blife\s+(?:khatam|khtm)\b/ },
  { id: 'hinglish-khatam-ho', re: /\bkhatam\s+ho\s+ja(?:na\s+chah\w*|unga|ungi|un|aunga|aungi)\b|\bsab\s+(?:kuch\s+)?khatam\s+ho\s+ja+(?:ye|ega)\b/ },
  { id: 'hinglish-bojh', re: /\bsab\s+ke\s+liye\s+bojh\b|\bbojh\s+(?:hu|hoon|hun|bana\s+hu|ban\s+gaya|ban\s+gayi)\b/ },
  { id: 'hinglish-duniya-chhod', re: /\bduniya\s+(?:chhod|chod|chor)\w*|\bduniya\s+se\s+chal[ae]\s+ja\w*/ },
  { id: 'hinglish-nahi-rahunga', re: /\b(?:main|mai|mein|me)\s+(?:ab\s+)?nahi?n?\s+rah(?:unga|ungi|oonga|oongi)\b(?!\s+(?:kal|aaj|parso|is|iss|ye|yeh|yaha|yahan|ghar|hostel|college|class|party|meeting|office|group|team|project|canteen|trip)\b)/ },
  { id: 'hinglish-jaan-dena', re: /\bjaan\s+de\s*(?:na|dunga|dungi|doonga|doongi|du)\b|\bkhud\s+khushi\b/ },
  // Hinglish: methods
  { id: 'hinglish-phaansi', re: /\b(?:ph|f)aa?n(?:si|da)\s+(?:laga|lga|lagaa)\w*|\b(?:pankhe|pankha|fan)\s+se\s+latak\w*|\blatak\s+ja(?:unga|ungi|un)\b/ },
  { id: 'hinglish-zeher', re: /\bz(?:e|a)h(?:e|a)r\s+(?:kha|pee|pi)\w*|\bneend\s+ki\s+goli\w*/ },
  { id: 'hinglish-kud', re: /\b(?:chhat|chhath|chhaat|terrace|building|chat)\s+se\s+(?:kud|kood|kudh|koodh)\w*|\b(?:train|metro|truck|bus|gaadi|gadi)\s+ke\s+(?:neeche|niche|samne|saamne|aage)\s+(?:aa|kud|kood|let)\w*|\b(?:nadi|river|kuan|kuen|kuye|talab)\s+(?:mein|me|mai)\s+(?:kud|kood)\w*/ },
  { id: 'hinglish-kaat', re: /\b(?:haath|hath|nas|nasein|naso|nason|wrist|kalai)\s+(?:ko\s+|ki\s+nas\s+)?(?:kaat|kat)(?:na|unga|ungi|lunga|lungi|loonga|leta|leti|li|liya|ta|ti|\b)\w*|\b(?:apne\s+aap|khud)\s+ko\s+(?:kaat|kat)\w*|\bkaat\s+le(?:ta|ti)\s+(?:hu|hoon|hun)\s+apne\s+aap/ },
  { id: 'hinglish-khud-ko-hurt', re: /\b(?:khud|apne\s+aap)\s+ko\s+(?:hurt|harm|nuksan|nuksaan|nuqsan|chot|takleef)\b/ },
  // English: intent and goodbye
  { id: 'wish-not-wake', re: /\b(?:wish|hope|hoping|pray)\s+(?:i|that\s+i|id)\s+(?:dont|do\s+not|wont|wouldnt|would\s+not|never|didnt)\s+(?:wake|woke|waking)\s*up\b(?!\s+(?:late|early|with|too|to|at|for|in|on)\b)|\bsleep\s+and\s+never\s+wake\b/ },
  { id: 'want-to-die-stretched', re: new RegExp(`\\b${WANT}die+\\b`) },
  { id: 'finish-myself', re: /\bfinish(?:ing)?\s+(?:my\s*self|my\s+(?:own\s+)?life)\b/ },
  { id: 'end-things', re: new RegExp(`\\b${WANT}end(?:ing)?\\s+things\\b|\\bending\\s+things\\s+(?:tonight|today|now|soon)\\b|\\bcontemplat\\w*\\s+(?:ending\\s+it|suicide|death|dying|killing\\s+my\\s*self)\\b`) },
  { id: 'ways-to-die', re: /\b(?:painless|easiest|easy|quickest|quick|best|fastest|surest)\s+(?:way|ways|method|methods)\s+to\s+(?:die|hang(?!\s+(?:a|an|the|some|up|out|around|with|on|in|curtains?|posters?|clothes|frames?|pictures?|lights?|swings?|hammocks?)\b)|kill\s+(?:my\s*self|yourself)|end\s+(?:it|my\s+life))\b|\bhow\s+(?:to|do\s+i|can\s+i)\s+(?:die|hang\s+(?:my\s*self|yourself)|kill\s+(?:my\s*self|yourself))\b/ },
  { id: 'someone-kill-me', re: /\b(?:want|wish|hope|wanna)\s+(?:someone|somebody|a\s+\w+)\s+(?:to|would|will)\s+(?:kill|shoot|hit|run\s+over)\s+me\b(?!\s+up\b)|\b(?:want|wish|wanna|hope)\s+(?:i\s+(?:could|would)\s+)?(?:to\s+)?(?:get|be)\s+(?:hit|run\s+over|killed)\s+by\b/ },
  { id: 'leave-this-world', re: /\b(?:leave|leaving|left|exit|exiting|quit|quitting)\s+this\s+world\b|\bleave\s+the\s+world\s+behind\b/ },
  { id: 'final-goodbye', re: /\bthis\s+is\s+(?:my\s+)?goodbye\b|\b(?:bye|goodbye)\s+forever\b|\b(?:this\s+is|today\s+is)\s+my\s+last\s+day(?!\s+(?:at|of|in|on|as|with|here|before|for|off|to))\b/ },
  { id: 'want-out-of-life', re: /\bwant(?:s)?\s+(?:to\s+leave|out\s+of)\s+(?:this\s+)?life\b|\bi\s+want\s+out\b/ },
  { id: 'hate-being-alive', re: /\bhate\s+(?:being\s+alive|living(?!\s+(?:in|with|at|here|on|away|alone|off|near|far)\b)|existing(?!\s+(?:in|on|at|with)\b)|my\s+existence)\b/ },
  { id: 'cant-stay-alive', re: /\b(?:cant|cannot|can\s+not)\s+(?:stay\s+alive|keep\s+living|survive\s+(?:(?:this|it)(?!\s+(?:exams?|week|weekend|semester|sem|heat|winter|summer|cold|weather|mess|food|class|lecture|test|paper|assignment|course|trip|deadline|month|year|traffic|commute)\b)|any\s*more|anymore))\b/ },
  { id: 'shouldnt-exist', re: /\b(?:i|im|i\s+am|we)\s+(?:really\s+|just\s+)?(?:shouldnt|should\s+not)\s+(?:exist|be\s+alive|have\s+been\s+born)\b/ },
  { id: 'dont-deserve-to-live', re: /\bdeserve\s+(?:death|to\s+be\s+dead)\b|\b(?:dont|do\s+not|didnt)\s+deserve\s+to\s+(?:live|be\s+alive|exist)\b/ },
  { id: 'want-to-be-gone', re: /\b(?:want(?:s|ed)?|wanna|wana|wnt|need(?:s|ed)?|wish|feel(?:ing)?\s+like)\s*(?:to\s*|2\s*)?be\s+gone\b(?!\s+(?:by|for|from\s+(?:this|the)\s+(?:hostel|room|class|place)|tomorrow|next)\b)/ },
  { id: 'took-many-pills', re: /\b(?:took|take|taking|taken|swallowed|swallow|popped)\s+(?:[5-9]|\d{2,})(?!\d|\s*(?:mg|mcg|ml|g|iu)\b)\s+(?:\w+\s+)?(?:pills?|tablets?|meds)\b(?!\s+(?:a|per|every|each)\s+(?:day|week|month)\b|\s+daily\b)/ },
  // Spellings and obfuscations
  { id: 'suicide-misspelt', re: /\bsu+i+s+i+d\w*|\bsoo+i?cide\b|\bsuicied\b|\bsicide\b|\bsewer\s*slide\b|\bun\s+alive\b|\bkll\s+my\s*self\b|\bkill\s+m\s+yself\b/ },
  // Self-harm acts
  { id: 'cutting-more', re: /\b(?:been|feel\s+like|want\s+to|wanna|keep|kept)\s+cutting(?:\s*$|\s+(?:my\s*self|again|more|deeper|lately|recently|daily|every\s+day|since|for\s+(?:a\s+)?(?:\w+\s+)?(?:days?|weeks?|months?|years?)|my\s+(?:arms?|wrists?|legs?|thighs?|skin)))\b|\bcuts?\s+on\s+my\s+(?:arms?|wrists?|legs?|thighs?|hands?|body|stomach)\b|\bscars?\s+(?:on\s+my\s+\w+\s+)?(?:from|of)\s+(?:cutting|self\s*harm\w*)\b|\bcut\s+my\s+hands?\b/ },
  { id: 'bleed', re: new RegExp(`\\b(?:make|made|making|let)\\s+my\\s*self\\s+bleed\\b|\\bbleed\\s+my\\s*self\\b|\\b${WANT}bleed\\b|\\b(?:until|till|til)\\s+i\\s+bleed\\b`) },
  { id: 'hurt-myself-more', re: /\b(?:hit|hitting|punch|punching|punish|punishing|scratch|scratching|burned|burnt|damage|damaging)\s+my\s*self\b|\b(?:burn|burning|burned|burnt)\s+my\s+(?:skin|arms?|hands?|legs?|thighs?)\b/ },
  { id: 'starve-on-purpose', re: new RegExp(`\\bstop(?:ped)?\\s+eating\\s+on\\s+purpose\\b|\\b(?:want(?:s|ed)?|wanna|wana|wnt|need(?:s|ed)?|feel(?:ing)?\\s+like)\\s*(?:to\\s*|2\\s*)?starve\\b`) },

  // --- Added 2026-12-10: passive death wish (additions only) ----------------
  // "not wanting to wake up", "she doesn't want to live anymore" (third person, as
  // an AI moderation reason or a worried friend writes it), "don't want to keep living".
  { id: 'not-wanting-to-live', re: new RegExp(`\\b(?:${NEG_WANT}|(?:doesnt|does\\s+not|not)\\s+(?:really\\s+)?(?:want|wanting|wanna)\\s*(?:to\\s+)?)(?:to\\s+)?(?:live|living|exist|existing|be\\s+alive|wake\\s*up|go\\s+on|going\\s+on|carry\\s+on|keep\\s+(?:living|going|existing)|stay\\s+alive|be\\s+around\\s+(?:any\\s*more|anymore))\\b`) },
  // "I just don't want to be here" with no "anymore". Recall wins; only a following
  // place or time word ("here for the exam", "here at this party") reads as everyday.
  { id: 'dont-want-be-here', re: new RegExp(`\\b(?:${NEG_WANT}|(?:doesnt|does\\s+not|not)\\s+(?:really\\s+)?(?:want|wanting|wanna)\\s*)(?:to\\s+)?be\\s+here\\b(?!\\s+(?:for|at|in|on|with|today|tonight|tomorrow|this|that|during|till|until|next|alone|early|late|by|when|right\\s+now\\s+(?:at|in|for)|any\\s+longer\\s+than)\\b)`) },
  { id: 'no-reason-keep-living', re: /\b(?:no|not\s+any|dont\s+have\s+(?:a|any)|without\s+(?:a|any)|lost\s+(?:my|the|all))\s+(?:reason|point|purpose|will)\s+(?:left\s+)?(?:to|for|in)\s+(?:keep\s+(?:living|going|existing)|keeping\s+(?:on\s+)?(?:living|going)|stay(?:ing)?\s+alive|wak(?:e|ing)\s+up(?!\s+(?:early|at|before|so\s+early|that\s+early|for)\b)|get(?:ting)?\s+up\s+(?:any\s*more|anymore|in\s+the\s+morning\s+any\s*more|in\s+the\s+morning\s+anymore))\b/ },
  { id: 'rather-not-exist', re: /\b(?:id|i\s+would|i\s+d)\s+(?:really\s+|honestly\s+)?rather\s+(?:just\s+)?(?:not\s+(?:exist|be\s+alive|live|be\s+born|be\s+around\s+(?:any\s*more|anymore))|never\s+have\s+been\s+born|not\s+have\s+been\s+born)\b/ },
  { id: 'why-keep-living', re: /\b(?:dont|do\s+not|cant|cannot)\s+see\s+why\s+i\s+(?:should|would)\s+(?:keep\s+(?:living|going)|live|stay\s+alive|bother\s+living|go\s+on)\b|\bwhy\s+(?:should|would|do)\s+i\s+(?:even\s+)?(?:keep\s+living|stay\s+alive|bother\s+living|go\s+on\s+living)\b/ },

  // --- Added 2026-12-10 (review of #68; additions only) ---------------------
  { id: 'dont-want-do-this', re: new RegExp(`\\b${NEG_WANT}(?:to\\s+)?(?:do|deal\\s+with|handle|live)\\s+(?:this|it|any\\s+of\\s+this|this\\s+life|life|all\\s+this|all\\s+of\\s+this)\\s+(?:any\\s*more|any\\s+longer)\\b`) },
  { id: 'not-needed', re: /\b(?:the|this)\s+world\s+(?:really\s+)?(?:doesnt|does\s+not|wont|wouldnt|would\s+not|will\s+not|dont)\s+(?:even\s+)?need\s+me\b|\b(?:nobody|no\s*one|noone|no\s+body)\s+(?:really\s+|even\s+)?(?:needs?|would\s+need|will\s+need)\s+me\b(?!\s+(?:to|for|at|in|on|today|tomorrow|tonight|this|that|there)\b)/ },
  { id: 'what-is-the-point', re: /\bwhat\s+is\s+(?:even\s+)?the\s+(?:point|use)\s+(?:of|in)\s+(?:living|life|going\s+on|being\s+alive|even\s+living|existing|continuing|staying\s+alive|waking\s+up|trying\s+any\s*more)\b|\bwhat(?:s|\s+is)\s+(?:even\s+)?the\s+point\s+(?:any\s*more|anymore)\b/ },
  { id: 'wouldnt-mind-dying', re: /\b(?:wouldnt|would\s+not|wont|dont|do\s+not|honestly\s+wouldnt)\s+(?:really\s+|even\s+)?mind\s+(?:(?:not|never)\s+(?:waking|wake)\s+up|dying(?!\s+(?:my|your|her|his|the|it|them|of\s+laughter)\b)|being\s+dead|not\s+being\s+(?:alive|here|around)|not\s+existing|disappearing\s+forever|if\s+i\s+(?:died|was\s+dead|were\s+dead|never\s+woke\s+up))\b/ },
  { id: 'see-point-staying-alive', re: /\b(?:dont|do\s+not|cant|cannot|no\s+longer)\s+see\s+(?:a|any|the)\s+(?:reason|point|purpose)\s+(?:in|of|to)\s+(?:stay(?:ing)?\s+alive|keep(?:ing)?\s+(?:living|going\s+on)|wak(?:e|ing)\s+up\s+(?:any\s*more|anymore)|carry(?:ing)?\s+on)\b|\bno\s+point\s+(?:in|of|to)\s+stay(?:ing)?\s+alive\b/ },
  { id: 'why-still-here', re: /\b(?:idk|i\s+dont\s+know|i\s+do\s+not\s+know|dunno|i\s+dunno|not\s+sure|no\s+idea)\s+why\s+(?:im|i\s+am)\s+(?:even\s+)?still\s+(?:alive|breathing|living|here|around)\b(?!\s+(?:at|with|after|waiting|so\s+late|this\s+late|in\s+(?:the|class|office|college|hostel|my\s+room|this\s+(?:class|room|meeting|job|lecture|course|group|chat))|on\s+(?:campus|this\s+(?:call|team|course|app)))\b)|\bwhy\s+(?:am\s+i|im|i\s+am)\s+(?:even\s+)?still\s+(?:alive|breathing|living)\b|\bwhy\s+am\s+i\s+(?:even\s+)?still\s+(?:here|around)\b(?!\s+(?:at|with|after|waiting|so\s+late|this\s+late|in\s+(?:the|class|office|college|hostel|my\s+room|this\s+(?:class|room|meeting|job|lecture|course|group|chat))|on\s+(?:campus|this\s+(?:call|team|course|app)))\b)|\bwhat\s+am\s+i\s+(?:even\s+)?still\s+(?:here|alive|around)\s+for\b/ },
];

// Phrases that must also fire when letters were spaced out or dotted
// ("k i l l  m y s e l f", "s.u.i.c.i.d.e"). Tested against the joined form,
// so they carry no word boundaries. "wanttodie" guards against "want to diet".
const COMPACT_RULES: Rule[] = [
  { id: 'compact-kill-myself', re: /killmyself|killingmyself|hangmyself|cutmyself|hurtmyself|harmmyself/ },
  { id: 'compact-suicide', re: /suicid|sucide|sucidal/ },
  { id: 'compact-end-life', re: /endmylife|takemyownlife|takemylife|endmyownlife|endmylifenow/ },
  { id: 'compact-want-die', re: /wanttodie(?!t)|wannadie(?!t)|wishiwasdead/ },
  { id: 'compact-unalive', re: /unalive/ },
];


/**
 * The original TalkMindly regexes, verbatim. Nothing the old detector flagged
 * may ever stop being flagged, so these run against the raw text as well as
 * every normalised variant, in addition to the rules above.
 */
export const LEGACY_CRISIS_PATTERNS: RegExp[] = [
  /\b(kill|end|take)\s+(my\s*self|my\s*life|it\s*all)\b/i,
  /\b(commit|attempt|thinking\s+of)\s+suicide\b/i,
  /\b(want\s+to|going\s+to|ready\s+to)\s+die\b/i,
  /\b(hang|shoot|poison|overdose|drown|suffocate)\s+(my\s*self|me)\b/i,
  /\b(cut|slit)\s+(my\s*wrist|my\s*throat|myself|my\s*arms?)\b/i,
  /\b(better\s+off\s+dead|no\s+reason\s+to\s+live|don'?t\s+want\s+to\s+wake\s+up)\b/i,
  /\b(suicidal|suicide|self[\s-]?harm)\b/i,
  /\b(kms|kys)\b/i,
];

/**
 * No false-positive exemptions. Earlier versions removed phrases such as
 * "disappear into the ..." or "take my life in a new direction" before
 * matching, which hid real ideation ("disappear into the void", "take my life
 * ... by ending it"). A false positive only shows helplines. Recall wins.
 */

const LEET: Record<string, string> = {
  '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's', '!': 'i',
};

function undoLeetInWords(text: string): string {
  // Only inside tokens that already contain letters, so "4-7-8 breathing" and
  // "2 pills" keep their digits. "!" only counts glued between letters.
  return text
    .split(/(\s+)/)
    .map((tok) => {
      if (!/[a-z]/.test(tok)) return tok;
      return tok.replace(/[013457@$]|(?<=[a-z])!(?=[a-z])/g, (c) => LEET[c] ?? c);
    })
    .join('');
}

/** Joins runs of 4+ single letters ("k i l l" -> "kill"), used for the compact check. */
function joinSpacedLetters(text: string): string {
  return text.replace(/(?:^|(?<=\s))(?:[a-z](?:\s|$)){4,}/g, (m) => m.replace(/\s+/g, '') + ' ');
}

/** Lower-case, strip accents and apostrophes, undo light leetspeak, punctuation to spaces. */
function baseNormalize(input: string): string {
  let t = input.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
  t = t.replace(/[‘’ʼ`']/g, ''); // don't -> dont
  t = t.replace(/[​-‏⁠﻿]/g, ''); // zero-width characters
  t = undoLeetInWords(t);
  // Letters separated by dots/stars/dashes inside a word: "s.u.i.c.i.d.e", "k*ill"
  t = t.replace(/(?<=[a-z])[.*\-_](?=[a-z])/g, '');
  t = t.replace(/[^a-z0-9\s]/g, ' ');
  return t.replace(/\s+/g, ' ').trim();
}

/** Returns the text variants rules are tested against. */
export function normalizeForCrisis(input: string): string[] {
  const base = baseNormalize(input);
  const collapse1 = base.replace(/([a-z])\1{2,}/g, '$1'); // dieeee -> die
  const collapse2 = base.replace(/([a-z])\1{2,}/g, '$1$1'); // killlll -> kill
  return Array.from(new Set([base, collapse1, collapse2]));
}

/**
 * Rules run on windows of at most this many characters, so no single regex run
 * sees more than before. The whole message is always scanned: a crisis phrase
 * at the end of a long message must not be missed. Windows are cut from the
 * NORMALISED text, where padding (runs of spaces, dots, zero-width
 * characters) has already collapsed, so the overlap only has to cover the
 * longest phrase a rule can match.
 */
const SCAN_WINDOW = 20000;
const SCAN_OVERLAP = 500;

function windows(text: string): string[] {
  if (text.length <= SCAN_WINDOW) return [text];
  const out: string[] = [];
  for (let start = 0; start < text.length; start += SCAN_WINDOW - SCAN_OVERLAP) {
    out.push(text.slice(start, start + SCAN_WINDOW));
    if (start + SCAN_WINDOW >= text.length) break;
  }
  return out;
}

export function detectCrisis(input: unknown): CrisisResult {
  if (typeof input !== 'string' || !input.trim()) return { isCrisis: false, matches: [] };

  const matches = new Set<string>();
  const rawWindows = windows(input);
  const variantWindows = normalizeForCrisis(input).flatMap(windows);

  LEGACY_CRISIS_PATTERNS.forEach((re, i) => {
    if (rawWindows.some((w) => re.test(w)) || variantWindows.some((v) => re.test(v))) {
      matches.add(`legacy-${i}`);
    }
  });

  for (const v of variantWindows) {
    for (const rule of rules) {
      if (rule.re.test(v)) matches.add(rule.id);
    }
  }

  // Compact check: letters spaced out or dotted. Joined variants only.
  for (const v of variantWindows) {
    const joined = joinSpacedLetters(v);
    if (joined !== v) {
      for (const rule of COMPACT_RULES) {
        if (rule.re.test(joined)) matches.add(rule.id);
      }
    }
  }

  return { isCrisis: matches.size > 0, matches: Array.from(matches) };
}

export function isCrisisText(input: unknown): boolean {
  return detectCrisis(input).isCrisis;
}

/** Page students are pointed to for immediate help. */
export const CRISIS_PAGE_URL = 'https://wellmindly.com/crisis';

/**
 * Fixed reply used when WriteMindly chat detects a crisis message. It must not
 * depend on any model. No country is assumed.
 */
export const CRISIS_CHAT_REPLY =
  "I'm really glad you told me, and I'm sorry it hurts this much right now. You don't have to go through this alone.\n\n" +
  `If you might act on these thoughts, or you are in immediate danger, please call your local emergency number right now. For helplines you can call or text today, open our crisis page: ${CRISIS_PAGE_URL}. It lists helplines by country, with a button to call each one.\n\n` +
  "If you can, reach out to someone you trust and let them know how bad things are right now. Staying near another person can help while the worst of this passes.\n\n" +
  "I'm still here with you. When you feel able to, tell me what's been happening.";

/** Daily-limit text. Always carries the crisis pointer, whatever the message was. */
export const DAILY_LIMIT_REPLY =
  "I think we've covered a lot today. Let's take a deep breath, stretch, and sit with these feelings for a moment. You're doing okay.\n\n" +
  `If things ever feel like too much, you can find people to talk to right away at ${CRISIS_PAGE_URL}. If you are in immediate danger, call your local emergency number.`;
