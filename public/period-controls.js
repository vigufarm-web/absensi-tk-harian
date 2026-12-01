export { monthRange, workDate } from './period-rules.js';

const monthName=new Intl.DateTimeFormat('id-ID',{month:'long',timeZone:'UTC'});

export function setPeriodFields(form,date) {
  const {month,year}=form.elements;
  if (!month.options.length) {
    for (let index=0;index<12;index++) {
      month.add(new Option(monthName.format(new Date(Date.UTC(2020,index,1))),String(index+1).padStart(2,'0')));
    }
  }
  year.defaultValue=date.slice(0,4);
  for (const option of month.options) option.defaultSelected=option.value===date.slice(5,7);
  month.value=date.slice(5,7);
  year.value=date.slice(0,4);
}

export function periodSelection(form) {
  const {month,year,part}=form.elements;
  return {month:year.value+'-'+month.value,part:part.value};
}
