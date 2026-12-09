window.D1Workspace = (function() {
  var LIST_URL = '/api/diagrams';
  var state = { id: null, title: '', version: 0 };

  function newId() {
    if (window.crypto != null && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }

    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(character) {
      var random = Math.random() * 16 | 0;
      var value = character === 'x' ? random : ((random & 0x3) | 0x8);

      return value.toString(16);
    });
  }

  function requestJson(url, options) {
    return fetch(url, options).then(function(response) {
      if (response.ok) {
        return response.json();
      }

      return response.json().catch(function() {
        return {};
      }).then(function(body) {
        throw new Error(body.error || ('request failed with ' + response.status));
      });
    });
  }

  function graphModelFrom(xml) {
    var doc = mxUtils.parseXml(xml);
    var root = doc.documentElement;

    if (root.nodeName === 'mxGraphModel') {
      return root;
    }

    if (root.nodeName === 'mxfile') {
      var model = root.getElementsByTagName('mxGraphModel')[0];

      if (model != null) {
        return model;
      }

      var diagram = root.getElementsByTagName('diagram')[0];

      if (diagram != null && diagram.textContent.length > 0 && typeof Graph !== 'undefined' &&
          typeof Graph.decompress === 'function') {
        return mxUtils.parseXml(Graph.decompress(diagram.textContent)).documentElement;
      }
    }

    throw new Error('unsupported diagram format');
  }

  function save(ui) {
    var current = ui.getCurrentFile();
    var suggested = state.title;

    if (suggested.length === 0) {
      suggested = (current != null && current.getTitle() != null) ? current.getTitle() : 'Untitled';
    }

    var title = mxUtils.prompt('Save to workspace. Title:', suggested);

    if (title == null || title.trim().length === 0) {
      return;
    }

    title = title.trim();
    var id = state.id || newId();
    var xml = ui.getFileData(true);

    requestJson(LIST_URL + '/' + id, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: title, xml: xml, version: state.version })
    }).then(function(result) {
      state = { id: id, title: title, version: result.version };
      mxUtils.alert('Saved "' + title + '" as version ' + result.version + '.');
    }).catch(function(error) {
      window.console && console.error('d1 save failed', error);
      mxUtils.alert('Save failed: ' + error.message);
    });
  }

  function load(ui, id) {
    return requestJson(LIST_URL + '/' + id).then(function(body) {
      state = { id: body.id, title: body.title, version: body.version };
      ui.editor.setGraphXml(graphModelFrom(body.xml));
      ui.editor.setFilename(body.title);
    });
  }

  function showPicker(ui, diagrams) {
    var container = document.createElement('div');
    container.style.boxSizing = 'border-box';
    container.style.height = '100%';
    container.style.overflowY = 'auto';
    container.style.padding = '8px';

    var window_ = new mxWindow('Open from workspace', container, 120, 120, 360, 320, true, true);
    window_.setMaximizable(false);
    window_.setClosable(true);
    window_.setResizable(true);

    if (diagrams.length === 0) {
      container.appendChild(document.createTextNode('No diagrams saved yet.'));
      window_.setVisible(true);

      return;
    }

    diagrams.forEach(function(diagram) {
      var button = mxUtils.button(diagram.title, function() {
        load(ui, diagram.id).then(function() {
          window_.destroy();
        }).catch(function(error) {
          window.console && console.error('d1 open failed', error);
          mxUtils.alert('Open failed: ' + error.message);
        });
      });

      button.style.display = 'block';
      button.style.marginBottom = '4px';
      button.style.width = '100%';
      container.appendChild(button);
    });

    window_.setVisible(true);
  }

  function open(ui) {
    requestJson(LIST_URL).then(function(payload) {
      showPicker(ui, payload.diagrams || []);
    }).catch(function(error) {
      window.console && console.error('d1 list failed', error);
      mxUtils.alert('Cannot list workspace diagrams: ' + error.message);
    });
  }

  function install(ui) {
    if (ui.editor == null || ui.editor.isChromelessView() || ui.d1WorkspaceInstalled) {
      return;
    }

    ui.d1WorkspaceInstalled = true;

    mxResources.parse('d1Save=Save to workspace');
    mxResources.parse('d1Open=Open from workspace');

    ui.actions.addAction('d1Save', function() {
      save(ui);
    });

    ui.actions.addAction('d1Open', function() {
      open(ui);
    });

    var menu = ui.menus.get('file');

    if (menu == null) {
      return;
    }

    var originalFunct = menu.funct;

    menu.funct = function(popupMenu, parent) {
      originalFunct.apply(this, arguments);
      ui.menus.addMenuItems(popupMenu, ['-', 'd1Save', 'd1Open'], parent);
    };
  }

  return { install: install, load: load };
})();
