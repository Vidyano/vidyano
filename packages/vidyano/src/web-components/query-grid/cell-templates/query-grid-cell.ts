import type { nothing, TemplateResult } from "lit";
import { property } from "lit/decorators.js";
import * as Vidyano from "@vidyano/core"
import { computed, observer, WebComponent } from "components/web-component/web-component"
import { QueryGridColumn } from "components/query-grid/query-grid-column"
import type { QueryGridRow } from "components/query-grid/query-grid-row"

// A value can hold a colon itself, as in url(https://...), so only the first colon separates the name
function parseStyleDeclaration(declaration: string): [string, string] {
    const index = declaration.indexOf(":");
    return index < 0 ? [declaration.trim(), ""] : [declaration.slice(0, index).trim(), declaration.slice(index + 1).trim()];
}

let resizeObserver: ResizeObserver;
resizeObserver = new ResizeObserver(allEntries => {
    window.requestAnimationFrame(() => {
        // Entries may be batched for multiple grids, make sure the event is dispatched to the correct grid

        const parents = new Map<HTMLElement, ResizeObserverEntry[]>();
        allEntries.forEach(e => {
            const parent = parents.get(e.target.parentElement) || parents.set(e.target.parentElement, []).get(e.target.parentElement);
            parent.push(e);
        });

        parents.forEach((entries, parent) => {
            try {
                // parent can be null if the the element is no longer in the DOM
                parent?.dispatchEvent(new CustomEvent("column-width-changed", {
                    detail: {
                        type: "cell",
                        entries: entries.map(e => {
                            let width = e["borderBoxSize"] != null ? e["borderBoxSize"][0].inlineSize : (<HTMLElement>e.target).offsetWidth;
                            return [(<QueryGridCell>e.target).column.name, width];
                        }),
                    },
                    bubbles: true,
                    cancelable: true,
                    composed: true
                }));
            }
            finally {
                entries.forEach(e => (e.target as QueryGridCell)._unobserve());
            }
        });
    });
});

export abstract class QueryGridCell extends WebComponent {
    #_observeOnConnected: boolean;
    #_lastMeasuredColumn: Vidyano.QueryColumn;
    #_isObserved: boolean;
    #typeHints: any;
    #_foregroundStyle: { currentValue?: string; originalValue?: string } = { currentValue: null };
    #_textAlignStyle: { currentValue?: string; originalValue?: string } = { currentValue: null };
    #_customStyles: Map<string, { currentValue?: string; originalValue?: string }> = new Map();
    #_customHoverStyles: Map<string, { currentValue?: string; originalValue?: string }> = new Map();

    @property({ type: Boolean, reflect: true })
    @computed(function(this: QueryGridCell, value: Vidyano.QueryResultItemValue): boolean {
        return !!value?.column.isSensitive;
    }, "value", { allowUndefined: true })
    declare readonly sensitive: boolean;

    @property({ type: Object })
    column: Vidyano.QueryColumn;

    // Subclasses override _valueChanged, so the observer dispatches through this instead of binding the base method
    @property({ type: Object })
    @observer(function(this: QueryGridCell, value: Vidyano.QueryResultItemValue, oldValue: Vidyano.QueryResultItemValue) {
        this._valueChanged(value, oldValue);
    })
    value: Vidyano.QueryResultItemValue;

    valueQueued: Vidyano.QueryResultItemValue;

    @property({ type: Boolean })
    @observer(function(this: QueryGridCell, isHovered: boolean, wasHovered: boolean) {
        this._isRowHoveredChanged(isHovered, wasHovered);
    })
    isRowHovered: boolean;

    connectedCallback() {
        super.connectedCallback();

        // Subscribes to the app's sensitivity, the subscription ends when the cell is disconnected
        this.toggleAttribute("is-app-sensitive", this.isAppSensitive);

        // The element was disconnected and re-connected to the DOM, attach the observer
        if (this.#_observeOnConnected) {
            this.#_observeOnConnected = false;

            this._observe();
        }
        else
            this._queueMeasure();
    }

    disconnectedCallback() {
        super.disconnectedCallback();

        // The element is disconnected from the DOM, un-attach the observer
        if (this.#_isObserved) {
            this._unobserve();

            // Make sure that the element is observed when it is re-connected to the DOM
            this.#_observeOnConnected = true;
        }
    }

    get isObserved() {
        return this.#_isObserved;
    }

    @observer("isAppSensitive")
    private _isAppSensitiveChanged(isAppSensitive: boolean) {
        this.toggleAttribute("is-app-sensitive", isAppSensitive);
    }

    private _queueMeasure() {
        // Don't try to measure if the cell is disconnected
        if (!this.isConnected)
            return;

        // Don't try to measure if the column that needs to be measured hasn't changed
        if (this.#_lastMeasuredColumn && this.#_lastMeasuredColumn.query === this.column?.query && this.#_lastMeasuredColumn.name === this.column.name)
            return;

        const row = this.parentElement as QueryGridRow;
        // Don't measure the cell when the row is not a query result item (sanity check), or still shows an item of the grid's previous query
        if (!(row?.item instanceof Vidyano.QueryResultItem) || row.item.query !== this.column?.query)
            return;

        // Only measure if this is the first non-group query grid row in the grid
        const rowContainer = row.parentElement as HTMLElement;
        const firstQueryGridRow = rowContainer.querySelector("vi-query-grid-row:not([is-group])");
        if (firstQueryGridRow !== row)
            return;

        // Update the last measured column and queue the measure
        this.#_lastMeasuredColumn = this.column;
        this._observe();
    }

    private _observe() {
        this.#_isObserved = true;
        resizeObserver.observe(this, { box: "border-box" });
    }

    _unobserve() {
        resizeObserver.unobserve(this);
        this.#_isObserved = false;
    }

    protected _valueChanged(itemValue: Vidyano.QueryResultItemValue, oldValue: Vidyano.QueryResultItemValue) {
        this._queueMeasure();

        // Prepare type hints for the cell
        this.#typeHints = Object.assign({}, itemValue?.item.typeHints, itemValue?.typeHints);

        if (!itemValue)
            this._clearCommonTypeHints();
        else
            this._applyCommonTypeHints(itemValue);

        // If row is already hovered when value changes, re-apply hover styles
        if (this.isRowHovered)
            this._applyHoverStyles(itemValue);
    }

    private _isRowHoveredChanged(isHovered: boolean, wasHovered: boolean) {
        if (isHovered === wasHovered || !this.value)
            return;

        if (isHovered)
            this._applyHoverStyles(this.value);
        else
            this._clearHoverStyles(this.value);
    }

    private _applyHoverStyles(itemValue: Vidyano.QueryResultItemValue) {
        if (!itemValue)
            return;

        const hoverStyleHint = this._getTypeHint(itemValue.column, "hoverstyle", null);
        if (hoverStyleHint) {
            const styleProps = hoverStyleHint.split(';').map(s => s.trim()).filter(s => !!s);
            styleProps.forEach(prop => {
                const [name, value] = parseStyleDeclaration(prop);
                if (name && value) {
                    let styleEntry = this.#_customHoverStyles.get(name);
                    if (!styleEntry) {
                        styleEntry = { currentValue: null, originalValue: this.style.getPropertyValue(name) };
                        this.#_customHoverStyles.set(name, styleEntry);
                    }

                    // Check if there's an active regular style hint for this property
                    const regularStyleEntry = this.#_customStyles.get(name);
                    if (regularStyleEntry && regularStyleEntry.currentValue !== null) {
                        // If a regular style is active, it becomes the original value for the hover style
                        styleEntry.originalValue = regularStyleEntry.currentValue;
                    }
                    // If no regular style, and no hover style was previously set, get current inline style
                    else if (styleEntry.currentValue === null) {
                         styleEntry.originalValue = this.style.getPropertyValue(name);
                    }

                    if (value !== styleEntry.currentValue) {
                        this.style.setProperty(name, value);
                        styleEntry.currentValue = value;
                    }
                }
            });
        }
    }

    private _clearHoverStyles(itemValue: Vidyano.QueryResultItemValue) {
        this.#_customHoverStyles.forEach((styleEntry, name) => {
            if (styleEntry.currentValue !== null) {
                // Revert to the original value (which could be a regular style hint or the initial style)
                this.style.setProperty(name, styleEntry.originalValue || null);
                styleEntry.currentValue = null;
                // No need to remove from map, originalValue is preserved for next hover
            }
        });

        // Re-apply non-hover styles if they exist, as hover might have overridden them
        if (itemValue) {
            this._applyCommonTypeHints(itemValue);
        }
    }

    private _applyCommonTypeHints(itemValue: Vidyano.QueryResultItemValue) {
        const foreground = this._getTypeHint(itemValue.column, "foreground", null);
        if (foreground !== this.#_foregroundStyle.currentValue) {
            if (this.#_foregroundStyle.originalValue === undefined) this.#_foregroundStyle.originalValue = this.style.color;
            this.style.color = this.#_foregroundStyle.currentValue = foreground || this.#_foregroundStyle.originalValue || null;
        }

        const textAlign = this._getTypeHint(itemValue.column, "horizontalcontentalignment", Vidyano.DataType.isNumericType(itemValue.column.type) ? "right" : null);
        if (textAlign !== this.#_textAlignStyle.currentValue) {
            if (this.#_textAlignStyle.originalValue === undefined) this.#_textAlignStyle.originalValue = this.style.textAlign;
            this.style.textAlign = this.#_textAlignStyle.currentValue = textAlign || this.#_textAlignStyle.originalValue || null;
        }

        const styleHint = this._getTypeHint(itemValue.column, "style", null);
        if (styleHint) {
            const styleProps = styleHint.split(';').map(s => s.trim()).filter(s => !!s);
            const newStyles = new Set<string>();
            styleProps.forEach(prop => {
                const [name, value] = parseStyleDeclaration(prop);
                if (name && value) {
                    newStyles.add(name);
                    let styleEntry = this.#_customStyles.get(name);
                    if (!styleEntry) {
                        styleEntry = { currentValue: null };
                        this.#_customStyles.set(name, styleEntry);
                    }

                    if (styleEntry.originalValue === undefined)
                        styleEntry.originalValue = this.style.getPropertyValue(name);

                    // Do not apply if a hover style is currently active for this property
                    const hoverStyleEntry = this.#_customHoverStyles.get(name);
                    if (hoverStyleEntry && hoverStyleEntry.currentValue !== null) {
                        // Update originalValue for the hover style if the base style changes
                        hoverStyleEntry.originalValue = value;
                        return;
                    }

                    if (value !== styleEntry.currentValue) {
                        this.style.setProperty(name, value);
                        styleEntry.currentValue = value;
                    }
                }
            });

            // Clear old styles that are not in the new style hint
            this.#_customStyles.forEach((styleEntry, name) => {
                if (!newStyles.has(name) && styleEntry.currentValue !== null) {
                    // Do not clear if a hover style is active for this property
                    const hoverStyleEntry = this.#_customHoverStyles.get(name);
                    if (hoverStyleEntry && hoverStyleEntry.currentValue !== null) {
                        return;
                    }

                    this.style.setProperty(name, styleEntry.originalValue || null);
                    styleEntry.currentValue = null;
                }
            });
        } else {
            // No style hint, clear all custom styles
            this.#_customStyles.forEach((styleEntry, name) => {
                // Do not clear if a hover style is active for this property
                const hoverStyleEntry = this.#_customHoverStyles.get(name);
                if (hoverStyleEntry && hoverStyleEntry.currentValue !== null) {
                    return;
                }

                if (styleEntry.currentValue !== null) {
                    this.style.setProperty(name, styleEntry.originalValue || null);
                    styleEntry.currentValue = null;
                }
            });
        }
    }

    private _clearCommonTypeHints() {
        if (this.#_foregroundStyle.originalValue !== undefined) {
            // Do not clear if a hover style is active for 'color'
            const hoverStyleEntry = this.#_customHoverStyles.get("color");
            if (!(hoverStyleEntry && hoverStyleEntry.currentValue !== null)) {
                this.style.color = this.#_foregroundStyle.originalValue || null;
            }
            this.#_foregroundStyle.currentValue = null;
        }

        if (this.#_textAlignStyle.originalValue !== undefined) {
            // Do not clear if a hover style is active for 'text-align'
            const hoverStyleEntry = this.#_customHoverStyles.get("text-align");
            if (!(hoverStyleEntry && hoverStyleEntry.currentValue !== null)) {
                this.style.textAlign = this.#_textAlignStyle.originalValue || null;
            }
            this.#_textAlignStyle.currentValue = null;
        }

        this.#_customStyles.forEach((styleEntry, name) => {
            // Do not clear if a hover style is active for this property
            const hoverStyleEntry = this.#_customHoverStyles.get(name);
            if (hoverStyleEntry && hoverStyleEntry.currentValue !== null) {
                return;
            }

            if (styleEntry.originalValue !== undefined) {
                this.style.setProperty(name, styleEntry.originalValue || null);
            } else {
                this.style.removeProperty(name);
            }
            styleEntry.currentValue = null;
        });
    }

    protected _getTypeHint(column: Vidyano.QueryColumn, name: string, defaultValue?: string): string {
        return column.getTypeHint(name, defaultValue, this.#typeHints);
    }

    /**
     * The cell type for columns without a registered cell type, set by vi-query-grid-cell-default.
     */
    static defaultCellType: QueryGridCellConstructor;

    static registerCellType(type: string, constructor: QueryGridCellConstructor) {
        registeredQueyGridCellTypes[type] = constructor;
    }

    static getCellTypeConstructor(type: string) {
        return registeredQueyGridCellTypes[type];
    }

    /**
     * Renders the cells of the matching columns with a template, inside the default cell.
     * A cell type registered for the column's type or presenter type hint takes precedence over every template,
     * and the latest registered template that matches wins. A value with a displayformat type hint shows the formatted text instead.
     * Cells that already show a column pick up a change with their next value.
     * @param typeOrPredicate The column type, or a predicate over the column (e.g. on a type hint or the column name).
     * @param render Returns the content of the cell for a value.
     * @returns A function that removes the registration.
     */
    static registerCellTemplate(typeOrPredicate: string | QueryGridCellTemplatePredicate, render: QueryGridCellTemplate): () => void {
        const registration: CellTemplateRegistration = {
            matches: typeof typeOrPredicate === "string" ? column => column.type === typeOrPredicate : typeOrPredicate,
            render
        };

        registeredCellTemplates.push(registration);
        cellTemplatesVersion++;

        return () => {
            if (registeredCellTemplates.remove(registration))
                cellTemplatesVersion++;
        };
    }

    /**
     * Increments on every template registration or removal.
     */
    static get cellTemplatesVersion(): number {
        return cellTemplatesVersion;
    }

    /**
     * Gets the template that renders the cells of a column, or undefined when a cell type is registered for the column or no template matches.
     */
    static getCellTemplate(column: QueryGridColumn | Vidyano.QueryColumn): QueryGridCellTemplate | undefined {
        if (!column || registeredCellType(column))
            return undefined;

        const queryColumn = column instanceof QueryGridColumn ? column.column : column;
        for (let i = registeredCellTemplates.length - 1; i >= 0; i--) {
            if (registeredCellTemplates[i].matches(queryColumn))
                return registeredCellTemplates[i].render;
        }

        return undefined;
    }

    /**
     * Gets the cell class to create for a column: the cell type registered under its presenter type hint, else the one registered for its type,
     * else the default cell, which renders the column's cell template when one matches.
     */
    static resolveCellType(column: QueryGridColumn | Vidyano.QueryColumn): QueryGridCellConstructor {
        return registeredCellType(column) || QueryGridCell.defaultCellType;
    }
}

export type QueryGridCellConstructor = new (...args:any[]) => QueryGridCell;

/**
 * Renders the content of a cell.
 * @param value The typed value of the cell (as QueryResultItem.getValue returns it).
 * @param column The query column of the cell.
 * @param item The item the row shows.
 */
export type QueryGridCellTemplate = (value: any, column: Vidyano.QueryColumn, item: Vidyano.QueryResultItem) => TemplateResult | string | typeof nothing;
export type QueryGridCellTemplatePredicate = (column: Vidyano.QueryColumn) => boolean;

type CellTemplateRegistration = { matches: QueryGridCellTemplatePredicate; render: QueryGridCellTemplate };

const registeredQueyGridCellTypes: { [type: string]: QueryGridCellConstructor} = {};
const registeredCellTemplates: CellTemplateRegistration[] = [];
let cellTemplatesVersion = 0;

function registeredCellType(column: QueryGridColumn | Vidyano.QueryColumn): QueryGridCellConstructor | undefined {
    const queryColumn = column instanceof QueryGridColumn ? column.column : column;
    const presenter = queryColumn.getTypeHint?.("presenter");

    return (presenter && registeredQueyGridCellTypes[presenter]) || registeredQueyGridCellTypes[column.type];
}
