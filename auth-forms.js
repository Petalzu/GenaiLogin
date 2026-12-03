function forms(html, url) {
    const { parse } = require('parse5');
    const result = [];
    const pending = [{ node: parse(html) }];
    while (pending.length) {
        const { node, parentForm } = pending.pop();
        let form = parentForm;
        if (node.tagName === 'form' || (form && node.tagName === 'input')) {
            const attr = name => node.attrs.find(item => item.name === name)?.value;
            if (node.tagName === 'form') {
                form = { action: new URL(attr('action') || url, url).href, method: (attr('method') || 'GET').toUpperCase(), fields: [] };
                result.push(form);
            } else {
                const name = attr('name');
                if (name) form.fields.push({ name, type: attr('type') || 'text', value: attr('value') || '' });
            }
        }
        // Template fragments have their own forms; their inputs do not belong to an outer form.
        const children = (node.content || node).childNodes;
        for (let i = (children?.length || 0) - 1; i >= 0; i--) pending.push({ node: children[i], parentForm: node.content ? undefined : form });
    }
    return result;
}

module.exports = { forms };
