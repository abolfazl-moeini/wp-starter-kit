/* global _, wpdev_initialize_selectizer, wpdev_selector, wpdev_selectizer */
(function($) {

  /** @type {Object.<string, string>} */
  var templateHtmlCache = {};

  /** @type {Object.<string, Function>} */
  var compiledTemplates = {};

  /**
   * Normalize Persian and Arabic character variants (Yeh, Kaf, Alef, Heh, Hamza, ZWNJ, Tashkeel, digits).
   * Ensures seamless searching across Windows, macOS, and mobile keyboards.
   *
   * @param {string} str
   * @return {string}
   */
  function normalizePersianText(str) {
    if (str === null || str === undefined) {
      return '';
    }
    return String(str)
      .replace(/[\u064A\u0649\u0626\u06D2\u06D3]/g, '\u06CC') // ي, ى, ئ, ے, ۓ -> ی (Arabic/Urdu Yeh to Persian Yeh)
      .replace(/[\u0643\u06AA]/g, '\u06A9') // ك -> ک (Arabic Kaf to Persian Keheh)
      .replace(/[\u0629\u06C0]/g, '\u0647') // ة, ۀ -> ه (Teh Marbuta to Heh)
      .replace(/\u0624/g, '\u0648') // ؤ -> و (Waw with Hamza to Waw)
      .replace(/[\u0622\u0623\u0625\u0671]/g, '\u0627') // آ, أ, إ, ٱ -> ا (Alef variants)
      .replace(/\u0621/g, '') // Standalone Hamza -> stripped
      .replace(/[\u064B-\u065F\u0670]/g, '') // Tashkeel / Harakat
      .replace(/\u0640/g, '') // Tatweel / Kashida
      .replace(/[\u0660-\u0669]/g, function(d) { return String.fromCharCode(d.charCodeAt(0) - 0x0660 + 48); }) // Arabic digits
      .replace(/[\u06F0-\u06F9]/g, function(d) { return String.fromCharCode(d.charCodeAt(0) - 0x06F0 + 48); }) // Persian digits
      .replace(/[\u200C\u200D\u00A0\uFEFF]/g, ' ') // ZWNJ / ZWJ / NBSP -> space
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^#(\d+)$/, '$1');
  }

  /**
   * Get template HTML from DOM with caching to prevent DOM queries during keystrokes.
   *
   * @param {string} name
   * @return {string}
   */
  function getTemplateHtml(name) {
    if (!name) {
      return '';
    }
    if (Object.prototype.hasOwnProperty.call(templateHtmlCache, name)) {
      return templateHtmlCache[name];
    }
    var $el = jQuery('#wpdev-template-' + name);
    var html = $el.length ? ($el.html() || '').trim() : '';
    if (html || (typeof document !== 'undefined' && document.readyState === 'complete')) {
      templateHtmlCache[name] = html;
    }
    return html;
  }

  /**
   * Transform a Selectize template into a safe Underscore template source:
   * - Triple braces `{{{ expr }}}` explicitly opt into unescaped HTML.
   * - Media fields (`avatar` / `image`) strip `<script>`, inline event handlers, and dangerous URI schemes.
   * - Every other bare `{{ expr }}` is automatically wrapped in `_.escape(...)` at the engine root.
   *
   * @param {string} rawHtml
   * @return {string}
   */
  function buildSafeSelectizeTemplateSource(rawHtml) {
    if (!rawHtml || typeof rawHtml !== 'string') {
      return '';
    }
    var rawSlots = [];
    var stage = rawHtml.replace(/\{\{\{([\s\S]+?)\}\}\}/g, function(__, expr) {
      var idx = rawSlots.length;
      rawSlots.push(String(expr).trim());
      return '\u0000WPDEV_RAW_' + idx + '\u0000';
    });

    stage = stage.replace(/\{\{([\s\S]+?)\}\}/g, function(__, expr) {
      var trimmed = String(expr).trim();
      if (!trimmed) {
        return '';
      }
      if (/^_\.escape\s*\(/.test(trimmed)) {
        return '{{ ' + trimmed + ' }}';
      }
      if (/\b(?:avatar|image)\b/.test(trimmed)) {
        return '{{ (function(__v){ return String(__v == null ? "" : __v).replace(/<script[\\s\\S]*?<\\/script>/gi, "").replace(/\\son[a-z]+\\s*=\\s*(?:"[^"]*"|\'[^\']*\'|[^\\s>]+)/gi, "").replace(/(href|src)\\s*=\\s*(["\'])\\s*(?:javascript|vbscript|data\\s*:\\s*text\\/html)[^"\']*\\2/gi, "$1=$2#$2"); })(' + trimmed + ') }}';
      }
      return '{{ _.escape(String((' + trimmed + ') == null ? "" : (' + trimmed + '))) }}';
    });

    return stage.replace(/\u0000WPDEV_RAW_(\d+)\u0000/g, function(__, idx) {
      var rawExpr = rawSlots[Number(idx)];
      return '{{ (' + rawExpr + ') == null ? "" : (' + rawExpr + ') }}';
    });
  }

  /**
   * Get compiled template function cached by template name.
   * Eliminates repetitive DOM lookups and template recompilation.
   *
   * @param {string} name
   * @return {Function|null}
   */
  function getCompiledTemplate(name) {
    if (!name) {
      return null;
    }
    if (Object.prototype.hasOwnProperty.call(compiledTemplates, name)) {
      return compiledTemplates[name];
    }
    var templateHtml = getTemplateHtml(name);
    if (!templateHtml) {
      return null;
    }
    compiledTemplates[name] = _.template(buildSafeSelectizeTemplateSource(templateHtml), {
      interpolate: /\{\{([\s\S]+?)\}\}/g,
    });
    return compiledTemplates[name];
  }

  /**
   * Build pre-normalized search string for an item across all relevant fields.
   * Handles Persian ZWNJ (نیم‌فاصله) dual-indexing so searches match both spaced and joined variants.
   *
   * @param {Object} item
   * @param {Object} [opts]
   * @return {string}
   */
  function buildItemNormSearch(item, opts) {
    if (!item || typeof item !== 'object') {
      return '';
    }
    var parts = [];
    var knownFields = [
      'name', 'post_title', 'title', 'text', 'label', 'display_name',
      'id', 'ID', 'code', 'reference_code', 'user_email', 'slug',
      'post_name', 'post_status', 'desc', 'description', 'section_title',
      'group', 'group_label', 'domain', 'path', 'type',
      'discount_description', 'webhook_url', 'siteurl'
    ];
    var seen = {};
    if (opts) {
      if (opts.valueField) knownFields.unshift(opts.valueField);
      if (opts.labelField) knownFields.unshift(opts.labelField);
      if (opts.searchField) {
        if (Array.isArray(opts.searchField)) {
          knownFields = opts.searchField.concat(knownFields);
        } else if (typeof opts.searchField === 'string' && opts.searchField.indexOf(',') !== -1) {
          knownFields = opts.searchField.split(',').map(function(s) { return s.trim(); }).filter(Boolean).concat(knownFields);
        } else {
          knownFields.unshift(opts.searchField);
        }
      }
    }
    for (var i = 0; i < knownFields.length; i++) {
      var k = knownFields[i];
      if (!k || seen[k]) continue;
      seen[k] = true;
      var val = item[k];
      if (val !== undefined && val !== null && typeof val !== 'object' && typeof val !== 'function') {
        parts.push(typeof val === 'string' ? val.replace(/<[^>]+>/g, ' ') : String(val));
      }
    }
    if (item.customer && typeof item.customer === 'object') {
      if (item.customer.display_name) parts.push(String(item.customer.display_name));
      if (item.customer.name) parts.push(String(item.customer.name));
      if (item.customer.user_email) parts.push(String(item.customer.user_email));
      seen.customer = true;
    }
    for (var prop in item) {
      if (Object.prototype.hasOwnProperty.call(item, prop) && !seen[prop] && prop.charCodeAt(0) !== 95 /* _ */ && prop.charCodeAt(0) !== 36 /* $ */) {
        if (prop === 'image' || prop === 'avatar' || prop === 'styles' || prop === 'classes') continue;
        var pval = item[prop];
        if (pval !== undefined && pval !== null && typeof pval !== 'object' && typeof pval !== 'function') {
          parts.push(typeof pval === 'string' ? pval.replace(/<[^>]+>/g, ' ') : String(pval));
        }
      }
    }

    var rawJoined = parts.join(' ');
    var normSpace = normalizePersianText(rawJoined);
    var normJoined = normalizePersianText(rawJoined.replace(/\u200C/g, ''));
    var compact = normSpace.replace(/\s+/g, '');
    var searchTokens = [normSpace];
    if (normJoined && normJoined !== normSpace) {
      searchTokens.push(normJoined);
    }
    if (compact && compact !== normSpace && compact !== normJoined) {
      searchTokens.push(compact);
    }
    return searchTokens.join(' ');
  }

  /**
   * Ensure model objects have standard keys (id, ID, value, name, post_title, title, type, formatted_price, image)
   * and pre-normalized search cache (_norm_search) for sub-millisecond lookups.
   *
   * @param {*} item
   * @param {Object} [opts]
   * @return {Object}
   */
  function normalizeModelItem(item, opts) {
    if (item === null || item === undefined) {
      return item;
    }
    if (typeof item !== 'object') {
      var scalar = item;
      item = {
        id: scalar,
        ID: scalar,
        value: scalar,
        name: String(scalar),
        post_title: String(scalar),
        title: String(scalar),
        text: String(scalar),
        label: String(scalar),
      };
    }
    const normId = item.id !== undefined ? item.id : item.ID;
    const normTitle = item.name !== undefined ? item.name : (item.post_title || item.title || item.text || item.label || '');
    item.id = normId;
    item.ID = normId;
    if (item.value === undefined) {
      item.value = normId;
    }
    item.name = normTitle;
    item.post_title = normTitle;
    item.title = normTitle;
    item.text = item.text || normTitle;
    item.type = typeof item.type !== 'undefined' ? item.type : '';
    item.formatted_price = typeof item.formatted_price !== 'undefined' ? item.formatted_price : '';
    item.image = typeof item.image !== 'undefined' ? item.image : '';
    item._norm_search = buildItemNormSearch(item, opts);
    return item;
  }

  function parseBooleanFlag(value) {
    if (value === true || value === 1 || value === '1' || value === 'true') {
      return true;
    }
    if (value === false || value === 0 || value === '0' || value === 'false') {
      return false;
    }
    return null;
  }

  function resolveClearable(el, explicitOption, isMulti) {
    if (isMulti) {
      return false;
    }
    var explicit = parseBooleanFlag(explicitOption);
    if (explicit !== null) {
      return explicit;
    }
    if (el) {
      var $el = jQuery(el);
      var attrVal = typeof el.getAttribute === 'function' ? el.getAttribute('data-clearable') : $el.attr('data-clearable');
      var fromAttr = parseBooleanFlag(attrVal);
      if (fromAttr !== null) {
        return fromAttr;
      }
      var fromData = parseBooleanFlag($el.data('clearable'));
      if (fromData !== null) {
        return fromData;
      }
      if (el.required || $el.is('[required]')) {
        return false;
      }
    }
    return true;
  }

  function attachSingleSelectBehavior(selectize, controlInput, options) {
    var isMulti = Boolean(options && options.isMulti);
    var isClearable = Boolean(options && options.isClearable);
    var singleStash = null;
    var isStashing = false;

    function stashAndClearSingle() {
      if (isMulti || selectize.isLocked || selectize.isDisabled || !selectize.items.length) {
        return;
      }
      singleStash = selectize.getValue();
      isStashing = true;
      try {
        selectize.clear(true);
      } finally {
        isStashing = false;
      }
      selectize.loadedSearches = {};
      selectize.showInput();
    }

    function restoreSingleStash() {
      if (singleStash !== null && singleStash !== undefined && !selectize.items.length) {
        selectize.setValue(singleStash, true);
      }
      singleStash = null;
    }

    function syncRemoveButtonA11y() {
      if (!isClearable || !selectize.$control || typeof selectize.$control.find !== 'function') {
        return;
      }
      var l10n = (window.wpdev_selectizer && window.wpdev_selectizer.i18n) || {};
      var removeLabel = l10n.remove || 'Remove';
      selectize.$control.find('.remove-single').each(function () {
        var btn = this;
        if (!btn.getAttribute('aria-label')) {
          btn.setAttribute('aria-label', removeLabel);
        }
        btn.setAttribute('title', removeLabel);
      });
    }

    if (!isMulti) {
      selectize.on('dropdown_open', function() {
        selectize.showInput();
        if (controlInput) {
          controlInput.focus();
        }
      });

      selectize.on('clear', function() {
        if (isStashing) {
          return;
        }
        singleStash = null;
        selectize.loadedSearches = {};
        selectize.showInput();
      });

      if (selectize.$control && typeof selectize.$control.on === 'function') {
        selectize.$control.on('mousedown', '.remove-single', function(event) {
          event.stopPropagation();
        });
        selectize.$control.on('click', '.remove-single', function(event) {
          event.stopPropagation();
        });
      }

      if (controlInput) {
        controlInput.addEventListener('keydown', function(event) {
          if (selectize.isLocked || selectize.isDisabled) {
            return;
          }
          var key = event.key || '';
          if (key === 'Escape' && singleStash !== null && !selectize.items.length) {
            if (typeof selectize.setTextboxValue === 'function') {
              selectize.setTextboxValue('');
            } else {
              controlInput.value = '';
            }
            selectize.lastValue = '';
            restoreSingleStash();
            return;
          }
          var isDeleteKey = key === 'Backspace' || key === 'Delete';
          if (isClearable && !selectize.items.length && singleStash !== null && isDeleteKey && (controlInput.value || '') === '') {
            singleStash = null;
            selectize.lastValue = '';
            selectize.loadedSearches = {};
            selectize.showInput();
            selectize.trigger('change', selectize.getValue());
            return;
          }
          if (!selectize.items.length) {
            return;
          }
          var modifier = event.ctrlKey || event.metaKey || event.altKey;
          var pasteShortcut = (key === 'v' || key === 'V') && (event.ctrlKey || event.metaKey) && !event.altKey;
          var isCompositionOrUnknown = key === 'Process' || key === 'Dead' || key === 'Unidentified';
          var isTypingChar = key.length === 1 && !modifier;
          if (!pasteShortcut && !isCompositionOrUnknown && !isTypingChar && !isDeleteKey) {
            return;
          }
          if (isClearable && isDeleteKey && (controlInput.value || '') === '') {
            singleStash = null;
            selectize.clear();
            return;
          }
          stashAndClearSingle();
        }, true);

        controlInput.addEventListener('paste', function() {
          stashAndClearSingle();
        }, true);
      }

      selectize.on('item_add', function() {
        singleStash = null;
        syncRemoveButtonA11y();
      });

      selectize.on('dropdown_close', function() {
        var typingValue = controlInput ? (controlInput.value || '') : '';
        if (selectize.isFocused && (typingValue !== '' || selectize.loading > 0)) {
          return;
        }
        restoreSingleStash();
      });

      selectize.on('blur', function() {
        restoreSingleStash();
      });

      syncRemoveButtonA11y();
    }

    return {
      stashAndClearSingle: stashAndClearSingle,
      restoreSingleStash: restoreSingleStash,
    };
  }

  window.wpdev_selector = function wpdev_selector(options) {

    options = _.defaults(options, {
      options: [],
      maxItems: 1,
      templateName: false,
      create: false,
    });

    if (Array.isArray(options.options)) {
      options.options = options.options.map(function(item) {
        return normalizeModelItem(item, options);
      });
    }

    // Pre-populate initialOptions with options.selected so Selectize knows about the selected item
    // BEFORE inspecting the input value, preventing the dummy option bug where key is locked with numeric ID.
    var initialOptions = Array.isArray(options.options) ? options.options.slice() : [];
    if (options.selected) {
      var rawSelected = Array.isArray(options.selected) ? options.selected : [options.selected];
      for (var s = 0; s < rawSelected.length; s++) {
        if (rawSelected[s] && typeof rawSelected[s] === 'object') {
          initialOptions.push(normalizeModelItem(rawSelected[s], options));
        }
      }
    }

    if (jQuery(options.el).data('init')) {

      return;

    } // end if;

    jQuery(options.el).data('__options', options);

    var maxItems = Number(options.maxItems) || 1;
    var isMulti = maxItems > 1;
    var isClearable = resolveClearable(options.el, options.clearable, isMulti);
    /** @type {JQuery.jqXHR|null} */
    var searchXhr = null;

    const select = jQuery(options.el).selectize({
      valueField: options.valueField,
      labelField: options.labelField,
      searchField: ['text', 'name', 'display_name', 'domain', 'path', 'title', 'desc', 'code', 'post_title', 'reference_code', 'id', 'ID'],
      options: initialOptions,
      maxItems: options.maxItems,
      create: options.create,
      // × for multi chips and for single fields that explicitly opt in via
      // data-clearable (e.g. removable filter selections). Other single ajax
      // fields (e.g. professor) change by searching again without a × control.
      plugins: (isMulti || isClearable) ? ['remove_button'] : [],
      // Avoid keeping the menu open (and re-rendering options) after each pick.
      closeAfterSelect: isMulti,
      // Highlighting re-walks the dropdown DOM on every refreshOptions().
      highlight: false,
      // Debounce typeahead before hitting wpdev_search (selectize wraps onSearchChange).
      loadThrottle: 300,
      score(search) {
        const normQuery = normalizePersianText(search);
        if (!normQuery) {
          return function() {
            return 1;
          };
        }

        const normTokens = normQuery.split(' ').filter(Boolean);
        const tokenCount = normTokens.length;
        const spaceQuery = ' ' + normQuery;
        const spaceTokens = new Array(tokenCount);
        for (let t = 0; t < tokenCount; t++) {
          spaceTokens[t] = ' ' + normTokens[t];
        }

        return function(item) {
          if (!item) {
            return 0;
          }
          const itemSearch = item._norm_search || (item._norm_search = buildItemNormSearch(item, options));
          if (!itemSearch) {
            return 0;
          }

          // Exact full query match
          let exactPos = itemSearch.indexOf(normQuery);
          if (exactPos === 0) {
            return 200 + (normQuery.length / itemSearch.length);
          }
          if (exactPos > 0) {
            let isWordStart = itemSearch.charCodeAt(exactPos - 1) === 32;
            if (!isWordStart) {
              const sp = itemSearch.indexOf(spaceQuery);
              if (sp !== -1) {
                exactPos = sp + 1;
                isWordStart = true;
              }
            }
            return (isWordStart ? 150 : 100) + (1 / (exactPos + 1));
          }

          if (tokenCount <= 1) {
            return 0;
          }

          // Multi-word token match: all tokens must be present
          let tokenScore = 0;
          for (let t = 0; t < tokenCount; t++) {
            const token = normTokens[t];
            let pos = itemSearch.indexOf(token);
            if (pos === -1) {
              return 0;
            }
            let isStart = (pos === 0 || itemSearch.charCodeAt(pos - 1) === 32);
            if (!isStart) {
              const spacePos = itemSearch.indexOf(spaceTokens[t]);
              if (spacePos !== -1) {
                pos = spacePos + 1;
                isStart = true;
              }
            }
            tokenScore += (isStart ? 10 : 2) + (token.length / (pos + 1));
          }

          return tokenScore;
        };
      },
      render: {
        option(option) {

          option = normalizeModelItem(option, options);

          const templateName = options.templateName ? options.templateName : (options.data && options.data.model ? options.data.model : '');

          let template = getCompiledTemplate(templateName);

          // CPT posts (professors, page, …) share ID/post_title with the page template.
          if (!template && option && (option.post_title || option.ID)) {
            template = getCompiledTemplate('page');
          }

          if (!template) {
            template = getCompiledTemplate('default');
          }

          if (!template) {
            const label = option.post_title || option.label || option.name || option.text || option.ID || option.id || '';
            return '<div class="wpdev-p-2">' + _.escape(String(label)) + '</div>';
          }

          try {
            return template(option);
          } catch (e) {
            const label = option.post_title || option.label || option.name || option.text || option.ID || option.id || '';
            return '<div class="wpdev-p-2">' + _.escape(String(label)) + '</div>';
          }

        },
      },
      load(query, callback) {

        if (searchXhr && searchXhr.readyState !== 4) {
          searchXhr.abort();
          searchXhr = null;
        }

        if (! query.length) {

          return callback();

        } // end if;

        const __options = jQuery(options.el).data('__options');
        const normalizedQuery = normalizePersianText(query);

        searchXhr = jQuery.ajax({
          // eslint-disable-next-line no-undef
          url: wpdev_selectizer.ajaxurl,
          type: 'POST',
          data: {
            ...__options.data,
            query: {
              search: '*' + (normalizedQuery || query) + '*',
            },
          },
          error(xhr, textStatus) {

            // Aborted on purpose by a newer keystroke — still invoke callback so
            // Selectize's loading counter stays balanced. Drop loadedSearches so
            // an incomplete query can be retried later.
            if (textStatus === 'abort') {
              if (selectize && selectize.loadedSearches) {
                delete selectize.loadedSearches[query];
              }
              callback();
              return;
            }

            searchXhr = null;
            callback();

          },
          success(res) {

            searchXhr = null;
            if (Array.isArray(res)) {
              res = res.map(function(item) {
                return normalizeModelItem(item, options);
              });
            }
            selectize.savedItems = res;

            callback(res);

          },
        });

      },
    });

    jQuery(options.el).attr('data-init', 1);

    const selectize = select[0].selectize;

    var controlInput = (selectize.$control_input && selectize.$control_input[0]) ? selectize.$control_input[0] : null;
    var singleBehavior = attachSingleSelectBehavior(selectize, controlInput, {
      isMulti: isMulti,
      isClearable: isClearable,
    });

    // Search on `input` (paste, IME/composition, autofill) instead of only keyup.
    // Skip duplicate work when Selectize's keyup handler already saw this value.
    if (controlInput) {
      controlInput.addEventListener('input', function () {
        if (selectize.isLocked || selectize.isDisabled) {
          return;
        }
        var value = controlInput.value || '';
        if (selectize.lastValue === value) {
          return;
        }
        if (value !== '') {
          singleBehavior.stashAndClearSingle();
        }
        selectize.lastValue = value;
        if (value === '') {
          selectize.loadedSearches = {};
        }
        selectize.onSearchChange(value);
        selectize.refreshOptions();
        selectize.trigger('type', value);
      });
    }

    /*
     * Makes sure this is reactive for vue
     */
    selectize.on('change', function(value) {

      const input = jQuery(select[0]);

      const vue_app = input.parents('[data-wpdev-app]').data('wpdev-app');

      if (vue_app && typeof window['wpdev_' + vue_app] !== 'undefined') {

        window['wpdev_' + vue_app][input.attr('name')] = value;

      } // end if;

    });

    selectize.on('item_add', function(value) {

      let active_item = {
        url: null,
      };

      jQuery.each(selectize.savedItems, function(index, item) {

        if (item.setting_id === value) {

          active_item = item;

        } // end if;

      });

      if (active_item.url) {

        window.location.href = active_item.url;

      } // end if;

    });

    if (options.selected) {

      // Clear any prior selections or dummy items before registering normalized option
      selectize.clear(true);
      selectize.clearOptions();

      const selected_values = (_.isArray(options.selected) ? options.selected : [options.selected]).map(function(item) {
        return normalizeModelItem(item, options);
      });

      selectize.addOption(selected_values);

      const valField = options.valueField || 'id';
      const selected = _.isArray(options.selected)
        ? _.pluck(selected_values, valField)
        : (typeof options.selected === 'object' && options.selected !== null
          ? (options.selected[valField] || options.selected.id || options.selected.ID || options.selected.value)
          : options.selected);

      selectize.setValue(selected, false);

    } // end if;

  };

  /**
   * Initialize a select field with a trailing “Add new item…” affordance.
   * Existing options remain selectable; typed values become new options.
   */
  function initCreatableSelectize(item) {
    var $item = jQuery(item);
    var isMultiple = Boolean(item.multiple) || Number($item.data('max-items')) > 1;
    var isClearable = resolveClearable(item, undefined, isMultiple);
    var config = window.wpdev_selectizer || {};
    var l10n = config.i18n || {};
    var addNewLabel = l10n.addNew || 'Add new item…';
    var addPrefix = l10n.addPrefix || 'Add "%s"';

    var select = $item.selectize({
      maxItems: isMultiple ? (Number($item.data('max-items')) || null) : 1,
      plugins: (isMultiple || isClearable) ? ['remove_button'] : [],
      create: function(input) {
        var raw = String(input || '').replace(/\s+/g, ' ').trim();
        if (!raw) {
          return false;
        }
        var normalized = normalizePersianText(raw);
        var instance = item.selectize || this;
        if (instance && instance.options) {
          var keys = Object.keys(instance.options);
          for (var i = 0; i < keys.length; i++) {
            var option = instance.options[keys[i]];
            if (!option) {
              continue;
            }
            var label = option.text !== undefined
              ? option.text
              : (option.label !== undefined ? option.label : (option.name !== undefined ? option.name : keys[i]));
            if (String(keys[i]) === raw || normalizePersianText(String(label)) === normalized) {
              return false;
            }
          }
        }
        return { value: raw, text: raw };
      },
      render: {
        option_create: function(data, escape) {
          var template = addPrefix.indexOf('%s') !== -1 ? addPrefix : 'Add "%s"';
          var value = data && data.input !== undefined ? String(data.input) : '';
          return '<div class="create">' + escape(template.replace('%s', value)) + '</div>';
        },
      },
    });

    var selectize = select && select[0] ? select[0].selectize : null;
    if (!selectize) {
      return;
    }

    var controlInput = selectize.$control_input && selectize.$control_input[0]
      ? selectize.$control_input[0]
      : null;
    var singleBehavior = attachSingleSelectBehavior(selectize, controlInput, {
      isMulti: isMultiple,
      isClearable: isClearable,
    });

    function beginNewEntry() {
      if (selectize.isLocked || selectize.isDisabled) {
        return;
      }
      if (!isMultiple) {
        singleBehavior.stashAndClearSingle();
      }
      if (controlInput) {
        selectize.showInput();
        controlInput.focus();
      }
      selectize.open();
      appendCreatableUi();
    }

    function appendCreatableUi() {
      var $content = selectize.$dropdown_content;
      if (!$content || !$content.length) {
        return;
      }
      $content.find('.wpdev-selectize-add-new').remove();

      // Selectize prepends its create option; move it to the end of the list.
      var $create = $content.children('.create').not('.wpdev-selectize-add-new');
      if ($create.length) {
        $content.append($create);
      }

      var query = controlInput ? String(controlInput.value || '') : String(selectize.lastValue || '');
      if (query.trim() === '') {
        var $add = jQuery('<div class="create wpdev-selectize-add-new" role="button" tabindex="0"></div>')
          .text('+ ' + addNewLabel);
        $add.on('mousedown', function(event) {
          event.preventDefault();
          event.stopPropagation();
        });
        $add.on('click', function(event) {
          event.preventDefault();
          event.stopPropagation();
          beginNewEntry();
        });
        $add.on('keydown', function(event) {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            beginNewEntry();
          }
        });
        $content.append($add);
      }
    }

    if (controlInput) {
      controlInput.addEventListener('input', function() {
        if (selectize.isLocked || selectize.isDisabled) {
          return;
        }
        var value = controlInput.value || '';
        if (selectize.lastValue === value) {
          appendCreatableUi();
          return;
        }
        if (value !== '') {
          singleBehavior.stashAndClearSingle();
        }
        selectize.lastValue = value;
        if (value === '') {
          selectize.loadedSearches = {};
        }
        selectize.onSearchChange(value);
        selectize.refreshOptions();
        selectize.trigger('type', value);
        appendCreatableUi();
      });
    }

    var originalRefreshOptions = selectize.refreshOptions;
    selectize.refreshOptions = function() {
      var result = originalRefreshOptions.apply(this, arguments);
      appendCreatableUi();
      return result;
    };

    var originalOpen = selectize.open;
    selectize.open = function() {
      var result = originalOpen.apply(this, arguments);
      appendCreatableUi();
      return result;
    };

    selectize.on('change', function(value) {
      var $el = jQuery(item);
      var vueApp = $el.parents('[data-wpdev-app]').data('wpdev-app');
      if (vueApp && typeof window['wpdev_' + vueApp] !== 'undefined') {
        window['wpdev_' + vueApp][$el.attr('name')] = value;
      }
    });

    selectize.on('item_add', function() {
      appendCreatableUi();
    });
  }

  window.wpdev_initialize_selectizer = function wpdev_initialize_selectizer(scope) {

    var $root = scope ? jQuery(scope) : jQuery(document);

    var $selectizeTargets = $root.is('[data-selectize]') ? $root.add($root.find('[data-selectize]')) : $root.find('[data-selectize]');
    $selectizeTargets.each(function(index, item) {
      if (item.selectize || jQuery(item).hasClass('selectized')) {
        return;
      }
      if (String(jQuery(item).attr('data-creatable')) === '1' || jQuery(item).data('creatable') === true || jQuery(item).data('creatable') === 1) {
        initCreatableSelectize(item);
        return;
      }
      var isPlainMultiple = Boolean(item.multiple) || Number(jQuery(item).data('max-items')) > 1;
      var isPlainClearable = resolveClearable(item, undefined, isPlainMultiple);
      var plainSelect = jQuery(item).selectize({
        plugins: (isPlainMultiple || isPlainClearable) ? ['remove_button'] : [],
      });
      var plainSelectize = plainSelect && plainSelect[0] ? plainSelect[0].selectize : null;
      if (plainSelectize && !isPlainMultiple) {
        var plainControlInput = plainSelectize.$control_input && plainSelectize.$control_input[0] ? plainSelectize.$control_input[0] : null;
        attachSingleSelectBehavior(plainSelectize, plainControlInput, {
          isMulti: isPlainMultiple,
          isClearable: isPlainClearable,
        });
      }
    });

    var $categoryTargets = $root.is('[data-selectize-categories]') ? $root.add($root.find('[data-selectize-categories]')) : $root.find('[data-selectize-categories]');
    $categoryTargets.each(function(index, item) {
      if (item.selectize || jQuery(item).hasClass('selectized')) {
        return;
      }
      jQuery(item).selectize({
        maxItems: jQuery(item).data('max-items') || 10,
        create(input) {
          return {
            value: input,
            text: input,
          };
        },
      });
    });

    var $modelTargets = $root.is('[data-model]') ? $root.add($root.find('[data-model]')) : $root.find('[data-model]');
    $modelTargets.each(function(index, item) {
      if (item.selectize || jQuery(item).hasClass('selectized') || jQuery(item).data('init')) {
        return;
      }

      var selectedData = jQuery(item).data('selected');
      if (typeof selectedData === 'string' && selectedData.trim().startsWith('[')) {
        try {
          selectedData = JSON.parse(selectedData);
        } catch (e) {
          // ignore parse error
        }
      }

      window.wpdev_selector({
        el: item,
        valueField: jQuery(item).data('value-field'),
        labelField: jQuery(item).data('label-field'),
        searchField: jQuery(item).data('search-field'),
        maxItems: jQuery(item).data('max-items'),
        clearable: resolveClearable(item, undefined, Number(jQuery(item).data('max-items')) > 1),
        selected: selectedData,
        options: [],
        data: {
          action: 'wpdev_search',
          model: jQuery(item).data('model'),
          number: 10,
          exclude: jQuery(item).data('exclude'),
          include: jQuery(item).data('include'),
        },
      });
    });

  };

  $(document).ready(function() {

    window.wpdev_initialize_selectizer();

    jQuery('body').on('wubox:load', function() {

      templateHtmlCache = {};
      compiledTemplates = {};
      window.wpdev_initialize_selectizer();

    });

  });

}(jQuery));
