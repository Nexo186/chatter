/* Emoji support — artwork by Twemoji (github.com/jdecked/twemoji, CC-BY 4.0).
   Parses emoji in text to <img> tags; falls back to native emoji if the CDN is unreachable. */
(function () {
  'use strict';

  const BASE = 'https://cdn.jsdelivr.net/gh/jdecked/twemoji@v15.1.0/assets/svg/';
  const ZWJ = '\u200D';

  const KEYCAP = '[0-9#*]\\uFE0F?\\u20E3';
  const PART = '[\\p{Extended_Pictographic}\\p{Emoji_Modifier}]';
  const SEQ =
    '(?:\\p{RI}\\p{RI}|' +
    PART + '(?:\\uFE0F|\\p{Emoji_Modifier}|\\u200D(?:' + KEYCAP + '|' + PART + '))*' +
    '|' + KEYCAP + ')';
  const RE = new RegExp(SEQ, 'gu');

  /* Twemoji filenames: lowercase hex codepoints joined by '-'. Their assets are
     inconsistent about U+FE0F (stripped standalone, sometimes kept in ZWJ sequences),
     so we generate both candidates and let the image loader pick whichever exists. */
  function fileName(seq, keepVs) {
    const out = [];
    for (const ch of seq) {
      const cp = ch.codePointAt(0);
      if (!keepVs && cp === 0xfe0f) continue;
      out.push(cp.toString(16));
    }
    return out.join('-');
  }

  function srcList(seq) {
    const strip = BASE + fileName(seq, false) + '.svg';
    const keep = BASE + fileName(seq, true) + '.svg';
    if (strip === keep) return [strip];
    return seq.includes(ZWJ) ? [keep, strip] : [strip, keep];
  }

  function segments(text) {
    const s = String(text == null ? '' : text);
    const out = [];
    let last = 0;
    for (const m of s.matchAll(RE)) {
      if (m.index > last) out.push({ type: 'text', value: s.slice(last, m.index) });
      const srcs = srcList(m[0]);
      out.push({ type: 'emoji', value: m[0], src: srcs[0], srcs });
      last = m.index + m[0].length;
    }
    if (last < s.length) out.push({ type: 'text', value: s.slice(last) });
    return out;
  }

  function makeEmoji(seg) {
    const img = document.createElement('img');
    img.className = 'emoji';
    img.alt = seg.value;
    img.draggable = false;
    img.loading = 'lazy';
    let hop = 0;
    img.addEventListener('error', () => {
      hop += 1;
      if (hop < seg.srcs.length) img.src = seg.srcs[hop];
      else img.replaceWith(document.createTextNode(img.alt));
    });
    img.src = seg.srcs[0];
    return img;
  }

  /* Append parsed text + emoji images to a container. */
  function render(container, text) {
    for (const seg of segments(text)) {
      container.appendChild(seg.type === 'text' ? document.createTextNode(seg.value) : makeEmoji(seg));
    }
  }

  const GROUPS = [
    ['Smileys', '😀 😃 😄 😁 😆 😅 😂 🤣 😊 😇 🙂🙃 😉 😌 😍 🥰 😘 😗 😙 😚 😋 😛 😝 😜 🤪 🤨 🧐 🤓 😎 🤩 🥳 😏 😒 😞 😟 😕 🙁 😣 😖 😫 😩 🥺 😢 😭 😤 😠 😡 🤬 🤯 😳 🥵 🥶 😱 😨 😰 😥 😓 🤗 🤔 🤭 🤫 🤥 😶 😐 😑 😬 🙄 😯 😦 😧 😮 😴 🤤 😪 😮‍💨 😵 😵‍💫 😶‍🌫️ 😈 👿 👻 💀 🤖 💩 🤡 👽'],
    ['Gestures & people', '👍👎👌✌️🤞🤟🤘🤙👈👉👆👇☝️✋🤚🖐🖖👋🤝🙏💪🦵🦶👂👃🧠👀👅👄💋🧑👨👩👧👦👶🧑‍🦰🧑‍🦱🧑‍🦳🧑‍🦲👨‍🚀👩‍🔬🧑‍🍳👨‍💼👩‍🏫🧑‍⚕️👨‍🔧👩‍🚒🧑‍🎨👨‍🌾👩‍💻👮🕵️💂👷🤰🤱🎅🤶🧙🧞🧝🧛🧟🧜🧚🙇🙋🙆🙅🤦🤷💇🧖💆🫵🫂'],
    ['Animals & nature', '🐶🐱🐭🐹🐰🦊🐻🐼🐨🐯🦁🐮🐷🐸🐵🙈🙉🙊🐒🐔🐧🐦🐤🦆🦅🦉🦇🐺🐗🐴🦄🐝🐛🦋🐌🐞🐜🦂🕷🕸🐢🐍🦎🐙🦑🦐🦞🦀🐡🐠🐟🐬🐳🐋🦈🦩🦕🦖🦚🦜🦢🦫🦦🦥🦔🌿🌸🌹🌺🌻🌷🌴🌵🌾🍁🍂🍃🌍🌎🌏🌙⭐☀️⛅☁️🌧❄️🌈🔥🌊🌪'],
    ['Food & drink', '🍏🍎🍐🍊🍋🍌🍉🍇🍓🍈🍒🍑🥭🍍🥥🥝🍅🥑🍆🥔🥕🌽🌶🥒🥬🥦🧄🧅🍄🥜🌰🍞🥐🥖🥨🧀🥚🍳🥞🧇🥓🍔🍟🍕🌭🥪🌮🌯🥗🍝🍜🍲🍣🍱🍤🍚🍥🥠🍦🍰🎂🧁🥧🍫🍬🍭🍮🍯☕🍵🧃🥤🍻🥂🥃🍸🍷🧂'],
    ['Activities', '⚽🏀🏈⚾🎾🏐🏉🎱🏓🏸🥅⛳🏹🎣🥊🥋🎽⛸🎿🏂🏋️🤸🤼🤽🤾🏆🥇🥈🥉🎖🏅🎫🎟🎪🎭🎨🎬🎤🎧🎼🎹🥁🎷🎺🎸🎻🎲♟🎯🎳🎮🕹🎰🧩🧧🎉🎊🎆🎇'],
    ['Travel & places', '🚗🚕🚌🚎🏎🚓🚑🚒🚐🛻🚚🚛🚜🛵🏍🚲🛴🛼🚉🚊🚝🚟🚠🚡🛩🛫🛬🚀🛸🚁🛶⛵🚤🛳🚢⛽🚏🚦🚥🚧🏖🏝🏔🗻🏕⛺🏠🏡🏢🏥🏦🏫🏬🏭🏯🏰💒🗼🗽⛲⛪🕌🕍🕋⛩🏨🏪'],
    ['Objects', '📱💻⌨🖥🖨📷📸📹🎥📞☎📟📠🔋🔌💡🔦🕯🧯💵💴💶💷💳🪙💰📦📫📮✉️📧📝📄📅📆🗒🗓📁📂🗂📇📈📉📊📋📌📍✂️📎🖇📐🖊🖋🖌🖍💼🧳🎩👑💍👓🕶🥽🎧🔊🔉🔈🔇🔔🔕⏱⏰⌚⌛📡🛰'],
    ['Symbols', '❤️🧡💛💚💙💜🖤🤍🤎💔❣️💕💞💓💗💖💘💝💟☮️✝️☪️🕉☸️✡️🔯🕎☯️☦️🛐⛎♈♉♊♋♌♍♎♏♐♑♒♓🆔⚛️🉑☢️☣️📴📳🈶🈚🈸🈺🈷️✴️🆚💮🉐㊙️🈴🈵🈹🈲🅰️🅱️🆎🆑🅾️🆘❌⭕🛑⛔📛🚫💯💢♨️🚷🚯🚳🚱🔞📵🚭❗❕❓❔‼️⁉️🔅🔆〽️⚠️🚸🔱⚜️🔰♻️✅🈯💹❇️✳️❎🌐💠Ⓜ️🌀💤🔢#️⃣*️⃣0️⃣1️⃣2️⃣3️⃣4️⃣5️⃣6️⃣7️⃣8️⃣9️⃣🔟➕➖✖️➗🟰♾️💲💱™️©️®️〰️➰➿'],
    ['Flags', '🇺🇸🇬🇧🇨🇦🇲🇽🇧🇷🇫🇷🇩🇪🇪🇸🇮🇹🇳🇱🇸🇪🇳🇴🇩🇰🇫🇮🇵🇱🇺🇦🇷🇺🇹🇷🇯🇵🇰🇷🇨🇳🇮🇳🇦🇺🇳🇿🇿🇦🇪🇬🇰🇪🇳🇬🇨🇱🇨🇴🇵🇪🇻🇪🇹🇭🇻🇳🇮🇩🇲🇾🇸🇬🇵🇭🇮🇱🇸🇦🇦🇪🇶🇦🇰🇼🇴🇲🇯🇴🇱🇧🇮🇶🇮🇷🇵🇰🇧🇩🇱🇰🇳🇵🇲🇲🇰🇭🇱🇦🇲🇳🇵🇬🇫🇯🇪🇹🇨🇲🇸🇳🇹🇬🇨🇮🇯🇲🇹🇹🇵🇦🇨🇷🏳️‍🌈🏴‍☠️🏳️‍⚧️']
  ];

  let pickerFilled = false;
  function fillPicker(el, onPick) {
    if (pickerFilled) return;
    pickerFilled = true;
    for (const [name, list] of GROUPS) {
      const head = document.createElement('div');
      head.className = 'emoji-cat';
      head.textContent = name;
      el.appendChild(head);
      const grid = document.createElement('div');
      grid.className = 'emoji-grid';
      for (const seg of segments(list)) {
        if (seg.type !== 'emoji') continue;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'emoji-cell';
        btn.setAttribute('aria-label', seg.value);
        btn.appendChild(makeEmoji(seg));
        btn.addEventListener('click', () => onPick(seg.value));
        grid.appendChild(btn);
      }
      el.appendChild(grid);
    }
  }

  window.EmojiKit = { segments, fileName, srcList, render, fillPicker, GROUPS, BASE };
})();
